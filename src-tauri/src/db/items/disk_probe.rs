use super::*;
use crate::db::models::ClipboardItemCursor;
use sqlx::sqlite::{SqliteConnectOptions, SqliteJournalMode, SqlitePoolOptions, SqliteSynchronous};

/// 合成重复片段、长文、富文本及悬空资源引用，唯一哈希模拟去重后的记录。
const INSERT: &str = r#"WITH RECURSIVE numbers(n) AS (
    VALUES(1) UNION ALL SELECT n+1 FROM numbers WHERE n < ?
)
INSERT INTO clipboard_items(id,kind,sub_kind,group_id,content,content_hash,search_text,
    summary,platform,is_pinned,is_favorite,is_sensitive,note,created_at,updated_at)
SELECT 'item-'||n,
    CASE n%20 WHEN 1 THEN 'image' WHEN 2 THEN 'files' ELSE 'text' END,
    CASE n%20 WHEN 3 THEN 'html' WHEN 4 THEN 'rtf' END,
    CASE WHEN n%3=0 THEN 'group' END,
    CASE n%20 WHEN 1 THEN 'missing-'||n||'.png'
        WHEN 2 THEN '["Z:\\missing-'||n||'.txt"]'
        WHEN 3 THEN '<p>sample '||n||'</p>'
        WHEN 4 THEN '{\rtf1 sample '||n||'}'
        WHEN 5 THEN printf('%08192d',n)
        ELSE 'repeated sample '||n END,
    'hash-'||n, CASE WHEN n%5=0 THEN 'xyzabc ' ELSE 'sample ' END||n,
    'summary '||n,'windows',n%11=0,n%7=0,n%17=0,CASE WHEN n%13=0 THEN 'note' END,
    strftime('%Y-%m-%dT%H:%M:%S+00:00',1700000000+n,'unixepoch'),
    strftime('%Y-%m-%dT%H:%M:%S+00:00',1700000000+n,'unixepoch')
FROM numbers"#;

/// 单连接下分别测分页和计数，首次查询单列，后续五次取中位数。
async fn measure(pool: &SqlitePool, label: &str, q: &ClipboardItemQuery) {
    let mut page = Vec::new();
    let mut count = Vec::new();
    for _ in 0..6 {
        let start = Instant::now();
        let (items, _, _) = query_items_page(pool, q).await.unwrap();
        page.push(start.elapsed().as_micros());
        assert!(!items.is_empty());
        let start = Instant::now();
        let total = fetch_items_count(pool, q, KeywordFilter::from_keyword(q.keyword.as_deref()))
            .await
            .unwrap();
        count.push(start.elapsed().as_micros());
        assert!(total >= q.offset + items.len() as i64);
    }
    page[1..].sort_unstable();
    count[1..].sort_unstable();
    let mut qb = QueryBuilder::<Sqlite>::new("EXPLAIN QUERY PLAN ");
    qb.push(LIST_SELECT_ITEM);
    append_list_page(
        &mut qb,
        q,
        &KeywordFilter::from_keyword(q.keyword.as_deref()),
    );
    let plan = qb
        .build_query_as::<(i64, i64, i64, String)>()
        .fetch_all(pool)
        .await
        .unwrap()
        .into_iter()
        .map(|row| row.3)
        .collect::<Vec<_>>()
        .join(" | ");
    println!("{label} {} {} {} {plan}", page[0], page[3], count[3]);
}

/// Compares a bounded sequential page with OFFSET after an already-known sort anchor.
async fn measure_cursor(pool: &SqlitePool, label: &str, q: &ClipboardItemQuery) {
    let total = fetch_items_count(pool, q, KeywordFilter::from_keyword(q.keyword.as_deref()))
        .await
        .unwrap();
    let last_valid_offset = (total - q.limit - 1).max(0);
    let offset = q.offset.min(last_valid_offset);
    let q = &ClipboardItemQuery {
        offset,
        ..q.clone()
    };

    let (anchor_items, _, _) = query_items_page(
        pool,
        &ClipboardItemQuery {
            limit: 1,
            ..q.clone()
        },
    )
    .await
    .unwrap();
    let anchor_item = anchor_items.into_iter().next().unwrap();
    let anchor = ClipboardItemCursor::from(&anchor_item);

    let mut cursor_page = Vec::new();
    let mut offset_page = Vec::new();
    for _ in 0..6 {
        let started = Instant::now();
        let (cursor_items, _, _) = query_items_page(
            pool,
            &ClipboardItemQuery {
                after: Some(anchor.clone()),
                offset: 0,
                ..q.clone()
            },
        )
        .await
        .unwrap();
        cursor_page.push(started.elapsed().as_micros());

        let started = Instant::now();
        let (offset_items, _, _) = query_items_page(
            pool,
            &ClipboardItemQuery {
                offset: q.offset + 1,
                ..q.clone()
            },
        )
        .await
        .unwrap();
        offset_page.push(started.elapsed().as_micros());
        assert_eq!(
            cursor_items
                .iter()
                .take(q.limit as usize)
                .map(|item| &item.id)
                .collect::<Vec<_>>(),
            offset_items.iter().map(|item| &item.id).collect::<Vec<_>>(),
        );
    }
    cursor_page[1..].sort_unstable();
    offset_page[1..].sort_unstable();

    let mut explain = QueryBuilder::<Sqlite>::new("EXPLAIN QUERY PLAN ");
    explain.push(LIST_SELECT_ITEM);
    append_list_page(
        &mut explain,
        &ClipboardItemQuery {
            after: Some(anchor.clone()),
            offset: 0,
            ..q.clone()
        },
        &KeywordFilter::from_keyword(q.keyword.as_deref()),
    );
    let plan = explain
        .build_query_as::<(i64, i64, i64, String)>()
        .fetch_all(pool)
        .await
        .unwrap()
        .into_iter()
        .map(|row| row.3)
        .collect::<Vec<_>>()
        .join(" | ");

    let mut offset_explain = QueryBuilder::<Sqlite>::new("EXPLAIN QUERY PLAN ");
    offset_explain.push(LIST_SELECT_ITEM);
    append_list_page(
        &mut offset_explain,
        &ClipboardItemQuery {
            offset: q.offset + 1,
            ..q.clone()
        },
        &KeywordFilter::from_keyword(q.keyword.as_deref()),
    );
    let offset_plan = offset_explain
        .build_query_as::<(i64, i64, i64, String)>()
        .fetch_all(pool)
        .await
        .unwrap()
        .into_iter()
        .map(|row| row.3)
        .collect::<Vec<_>>()
        .join(" | ");

    println!(
        "{label} cursor_offset={offset} cursor_median={}us offset_median={}us cursor_plan={plan} offset_plan={offset_plan}",
        cursor_page[3],
        offset_page[3],
    );
}

/// 在连接关闭前测量 WAL 文件分配量和空闲截断耗时。
#[tokio::test]
#[ignore = "manual mixed-data disk benchmark"]
async fn synthetic_disk_probe() {
    measure_sizes(&[
        1000,
        i64::from(crate::settings::DEFAULT_HISTORY_COUNT),
        i64::from(crate::settings::MAX_HISTORY_COUNT),
    ])
    .await;
}

/// 额外的中间规模和超上限旧库压力测试。
#[tokio::test]
#[ignore = "manual legacy database stress benchmark"]
async fn legacy_disk_stress_probe() {
    measure_sizes(&[50000, 200000]).await;
}

async fn measure_sizes(sizes: &[i64]) {
    for &n in sizes {
        let dir = tempfile::tempdir().unwrap();
        let options = SqliteConnectOptions::new()
            .filename(dir.path().join("probe.db"))
            .create_if_missing(true)
            .foreign_keys(true)
            .journal_mode(SqliteJournalMode::Wal)
            .synchronous(SqliteSynchronous::Normal);
        let pool = SqlitePoolOptions::new()
            .max_connections(1)
            .connect_with(options)
            .await
            .unwrap();
        sqlx::migrate!("./migrations").run(&pool).await.unwrap();
        sqlx::query("INSERT INTO clipboard_groups(id,name,icon,created_at,updated_at) VALUES('group','group','',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)").execute(&pool).await.unwrap();
        let wal = || {
            std::fs::metadata(dir.path().join("probe.db-wal"))
                .unwrap()
                .len()
        };
        println!("rows={n} initial={}", wal());
        let start = Instant::now();
        assert_eq!(
            sqlx::query(INSERT)
                .bind(n)
                .execute(&pool)
                .await
                .unwrap()
                .rows_affected(),
            n as u64
        );
        println!("insert={}ms wal={}", start.elapsed().as_millis(), wal());
        let mut checks = Vec::new();
        let mut scans = Vec::new();
        for _ in 0..7 {
            let start = Instant::now();
            assert!(!history_over_limit(&pool, n as u32).await.unwrap());
            checks.push(start.elapsed().as_micros());
            let start = Instant::now();
            assert!(sqlx::query("SELECT 1 FROM clipboard_items WHERE is_pinned = 0 AND is_favorite = 0 LIMIT 1 OFFSET ?")
                .bind(n).fetch_optional(&pool).await.unwrap().is_none());
            scans.push(start.elapsed().as_micros());
        }
        checks.sort_unstable();
        scans.sort_unstable();
        println!("history check median={}us offset={}us", checks[3], scans[3]);
        let base = ClipboardItemQuery {
            limit: 30,
            include_total: false,
            ..Default::default()
        };
        measure(&pool, "first", &base).await;
        measure(
            &pool,
            "deep",
            &ClipboardItemQuery {
                offset: n * 9 / 10,
                ..base.clone()
            },
        )
        .await;
        let filters = ClipboardItemQuery {
            group_id: Some("group".into()),
            favorite: Some(true),
            pinned: Some(true),
            kind: Some(ClipboardKind::Text),
            ..base.clone()
        };
        measure(&pool, "filters", &filters).await;
        for (word, offset) in [
            ("x", 0),
            ("xy", 0),
            ("xyz", 0),
            ("xyzabc", 0),
            ("xyzabc", n / 10),
        ] {
            measure(
                &pool,
                word,
                &ClipboardItemQuery {
                    keyword: Some(word.into()),
                    offset,
                    ..base.clone()
                },
            )
            .await;
        }
        measure_cursor(
            &pool,
            "deep before delete",
            &ClipboardItemQuery {
                offset: n * 9 / 10,
                ..base.clone()
            },
        )
        .await;
        measure_cursor(
            &pool,
            "xyzabc deep before delete",
            &ClipboardItemQuery {
                keyword: Some("xyzabc".into()),
                offset: n / 10,
                ..base.clone()
            },
        )
        .await;
        for step in ["import", "delete"] {
            if step == "delete" {
                let start = Instant::now();
                let deleted = sqlx::query("DELETE FROM clipboard_items WHERE rowid<=?")
                    .bind(n / 2)
                    .execute(&pool)
                    .await
                    .unwrap()
                    .rows_affected();
                assert_eq!(deleted, n as u64 / 2);
                println!("delete={}ms wal={}", start.elapsed().as_millis(), wal());
                measure(&pool, "clean", &base).await;
                measure(&pool, "filters", &filters).await;
            }
            let start = Instant::now();
            sqlx::query("ANALYZE").execute(&pool).await.unwrap();
            println!(
                "{step} analyze={}us wal={}",
                start.elapsed().as_micros(),
                wal()
            );
            measure(&pool, "analyzed", &base).await;
            measure(&pool, "filters", &filters).await;
        }
        let start = Instant::now();
        let frames = sqlx::query_as::<_, (i64, i64, i64)>("PRAGMA wal_checkpoint(TRUNCATE)")
            .fetch_one(&pool)
            .await
            .unwrap();
        println!(
            "truncate={}us frames={frames:?} wal={}",
            start.elapsed().as_micros(),
            wal()
        );
        measure_cursor(
            &pool,
            "deep after delete",
            &ClipboardItemQuery {
                offset: n * 9 / 10,
                ..base.clone()
            },
        )
        .await;
        measure_cursor(
            &pool,
            "xyzabc deep after delete",
            &ClipboardItemQuery {
                keyword: Some("xyzabc".into()),
                offset: n / 10,
                ..base.clone()
            },
        )
        .await;
        pool.close().await;
    }
}
