//! Windows drag-out 实现。
//!
//! - **文件**：使用 Shell 文件数据对象提供 CF_HDROP 和原生拖拽预览。
//! - **文本 / 富文本**（`start_drag_text`）：自实现 `IDataObject`，支持
//!   `CF_UNICODETEXT` + `CF_HTML`（注册名 "HTML Format"）+ `Rich Text Format`，
//!   接收方按偏好选格式（Word 优先 RTF，浏览器优先 HTML，纯文本退回 plain）。
//!
//! `CF_HTML` / `Rich Text Format` 不是系统常量，需 `RegisterClipboardFormatW` 注册
//! 拿 cfid；用 `OnceLock` 进程级缓存。CF_HTML 的 payload 必须带 Microsoft 定义的
//! header（`Version:0.9\r\nStartHTML:...`），否则 Word / Outlook 不识别。
//!
//! 通用约束：所有入口**必须在拥有窗口的线程上调用**（= Tauri 主线程），否则
//! `IDropSource::QueryContinueDrag` 会立刻返回 `DRAGDROP_S_CANCEL`，拖拽秒取消。
//!
//! `OleInitialize` 用进程级 `Once` 兜底，全程不 Uninitialize。

use std::iter::once;
use std::os::windows::ffi::OsStrExt;
use std::path::PathBuf;
use std::sync::{Once, OnceLock};

use tauri::WebviewWindow;
use windows::core::{implement, Error as WinError, Ref, BOOL, HRESULT, PCWSTR};
use windows::Win32::Foundation::{
    DRAGDROP_S_CANCEL, DRAGDROP_S_DROP, DRAGDROP_S_USEDEFAULTCURSORS, DV_E_FORMATETC, E_NOTIMPL,
    OLE_E_ADVISENOTSUPPORTED, S_OK,
};
use windows::Win32::System::Com::{
    IAdviseSink, IDataObject, IDataObject_Impl, IEnumFORMATETC, IEnumSTATDATA, DVASPECT_CONTENT,
    FORMATETC, STGMEDIUM, STGMEDIUM_0, TYMED_HGLOBAL,
};
use windows::Win32::System::DataExchange::RegisterClipboardFormatW;
use windows::Win32::System::Memory::{
    GlobalAlloc, GlobalLock, GlobalSize, GlobalUnlock, GMEM_FIXED,
};
use windows::Win32::System::Ole::{
    DoDragDrop, IDropSource, IDropSource_Impl, OleInitialize, ReleaseStgMedium, CF_UNICODETEXT,
    DROPEFFECT, DROPEFFECT_COPY,
};
use windows::Win32::System::SystemServices::{MK_LBUTTON, MODIFIERKEYS_FLAGS};

use crate::core::{AppError, Result};

static OLE_INIT: Once = Once::new();
static CF_HTML: OnceLock<u16> = OnceLock::new();
static CF_RTF: OnceLock<u16> = OnceLock::new();

fn ensure_ole_init() {
    OLE_INIT.call_once(|| unsafe {
        let _ = OleInitialize(None);
    });
}

/// 注册（或返回已缓存的）剪贴板自定义格式 id。同名格式在进程间共享 id。
fn register_format(name: &str, slot: &'static OnceLock<u16>) -> u16 {
    *slot.get_or_init(|| {
        let wide: Vec<u16> = std::ffi::OsStr::new(name)
            .encode_wide()
            .chain(once(0))
            .collect();
        let id = unsafe { RegisterClipboardFormatW(PCWSTR(wide.as_ptr())) };
        // 返回 0 表示注册失败；正常情况下不会发生。
        id as u16
    })
}

fn cf_html() -> u16 {
    register_format("HTML Format", &CF_HTML)
}

fn cf_rtf() -> u16 {
    register_format("Rich Text Format", &CF_RTF)
}

/// 按 Microsoft CF_HTML spec 构造 payload（UTF-8 字节流，含 header + 片段标记）。
///
/// header 字段是 ASCII 十进制偏移、固定 10 位宽，先写占位再回填实际偏移。
/// 包裹 `<!--StartFragment-->` / `<!--EndFragment-->` 注释，让接收方知道粘贴范围。
fn build_cf_html_payload(html: &str) -> Vec<u8> {
    const HEADER_TMPL: &str = "Version:0.9\r\n\
        StartHTML:0000000000\r\n\
        EndHTML:0000000000\r\n\
        StartFragment:0000000000\r\n\
        EndFragment:0000000000\r\n";
    const HTML_PREFIX: &str = "<html><body>\r\n<!--StartFragment-->";
    const HTML_SUFFIX: &str = "<!--EndFragment-->\r\n</body></html>";

    let mut buf = String::with_capacity(
        HEADER_TMPL.len() + HTML_PREFIX.len() + html.len() + HTML_SUFFIX.len(),
    );
    buf.push_str(HEADER_TMPL);
    let start_html = buf.len();
    buf.push_str(HTML_PREFIX);
    let start_fragment = buf.len();
    buf.push_str(html);
    let end_fragment = buf.len();
    buf.push_str(HTML_SUFFIX);
    let end_html = buf.len();

    let patch = |buf: &mut String, label: &str, value: usize| {
        let needle = format!("{label}:0000000000");
        let replacement = format!("{label}:{value:010}");
        if let Some(pos) = buf.find(&needle) {
            buf.replace_range(pos..pos + needle.len(), &replacement);
        }
    };
    patch(&mut buf, "StartHTML", start_html);
    patch(&mut buf, "EndHTML", end_html);
    patch(&mut buf, "StartFragment", start_fragment);
    patch(&mut buf, "EndFragment", end_fragment);

    buf.into_bytes()
}

/// 把字节缓冲拷到新的 HGLOBAL，包装成 STGMEDIUM 返回。
fn bytes_to_stgmedium(bytes: &[u8]) -> windows::core::Result<STGMEDIUM> {
    unsafe {
        let handle = GlobalAlloc(GMEM_FIXED, bytes.len())?;
        let ptr = GlobalLock(handle) as *mut u8;
        std::ptr::copy_nonoverlapping(bytes.as_ptr(), ptr, bytes.len());
        let _ = GlobalUnlock(handle);

        Ok(STGMEDIUM {
            tymed: TYMED_HGLOBAL.0 as u32,
            u: STGMEDIUM_0 { hGlobal: handle },
            pUnkForRelease: std::mem::ManuallyDrop::new(None),
        })
    }
}

/// 深拷贝一份 TYMED_HGLOBAL 的 STGMEDIUM：新建 HGLOBAL 并 memcpy。
/// 调用方拿到独立的句柄，释放它时不会影响我们持有的原始 medium。
unsafe fn clone_hglobal_medium(src: &STGMEDIUM) -> windows::core::Result<STGMEDIUM> {
    let src_handle = src.u.hGlobal;
    let size = GlobalSize(src_handle);
    let src_ptr = GlobalLock(src_handle) as *const u8;
    if src_ptr.is_null() {
        return Err(WinError::from_hresult(E_NOTIMPL));
    }

    let new_handle = match GlobalAlloc(GMEM_FIXED, size) {
        Ok(h) => h,
        Err(err) => {
            let _ = GlobalUnlock(src_handle);
            return Err(err);
        }
    };
    let dst_ptr = GlobalLock(new_handle) as *mut u8;
    std::ptr::copy_nonoverlapping(src_ptr, dst_ptr, size);
    let _ = GlobalUnlock(new_handle);
    let _ = GlobalUnlock(src_handle);

    Ok(STGMEDIUM {
        tymed: TYMED_HGLOBAL.0 as u32,
        u: STGMEDIUM_0 {
            hGlobal: new_handle,
        },
        pUnkForRelease: std::mem::ManuallyDrop::new(None),
    })
}

/// `IDragSourceHelper::InitializeFromBitmap` 内部会用 `SetData` 把若干私有格式
/// （`DragImageBits` / `DragWindow` / `IsShowingLayered` 等）塞回 data object，
/// `IDropTargetHelper` 在接收方一侧再 `GetData` 取出来渲染 ghost。所以我们必须
/// 支持任意 `SetData` 并在 `GetData` / `QueryGetData` 时回放——否则光标下没有预览图。
struct StoredEntry {
    format: FORMATETC,
    medium: STGMEDIUM,
}

// COM 单线程公寓里 Shell 同线程回调；这里只是为了让 `Mutex` 满足类型约束。
unsafe impl Send for StoredEntry {}
unsafe impl Sync for StoredEntry {}

impl Drop for StoredEntry {
    fn drop(&mut self) {
        unsafe {
            ReleaseStgMedium(&mut self.medium);
        }
    }
}

#[implement(IDataObject, Agile = false)]
struct RichDataObject {
    /// UTF-16 with trailing NUL，CF_UNICODETEXT 用。
    text_utf16: Vec<u16>,
    /// 已带 Microsoft CF_HTML header 的 UTF-8 字节流，None 表示不提供 HTML。
    html_bytes: Option<Vec<u8>>,
    /// 原样的 RTF 字节流（ASCII），None 表示不提供 RTF。
    rtf_bytes: Option<Vec<u8>>,
    /// Shell `IDragSourceHelper` 通过 `SetData` 注入的私有格式存储。
    extras: std::sync::Mutex<Vec<StoredEntry>>,
}

impl RichDataObject {
    fn new(plain: &str, html: Option<&str>, rtf: Option<&str>) -> Self {
        let text_utf16: Vec<u16> = std::ffi::OsStr::new(plain)
            .encode_wide()
            .chain(once(0))
            .collect();
        Self {
            text_utf16,
            html_bytes: html.map(build_cf_html_payload),
            rtf_bytes: rtf.map(|s| s.as_bytes().to_vec()),
            extras: std::sync::Mutex::new(Vec::new()),
        }
    }

    /// 判定 FORMATETC 是否落在我们支持的某个格式上。
    fn supported_format(&self, format: *const FORMATETC) -> Option<u16> {
        let fmt = unsafe { format.as_ref()? };
        if fmt.tymed as i32 != TYMED_HGLOBAL.0 || fmt.dwAspect != DVASPECT_CONTENT.0 {
            return None;
        }
        if fmt.cfFormat == CF_UNICODETEXT.0 {
            return Some(CF_UNICODETEXT.0);
        }
        if self.html_bytes.is_some() && fmt.cfFormat == cf_html() {
            return Some(fmt.cfFormat);
        }
        if self.rtf_bytes.is_some() && fmt.cfFormat == cf_rtf() {
            return Some(fmt.cfFormat);
        }
        None
    }

    fn alloc_for(&self, cf: u16) -> windows::core::Result<STGMEDIUM> {
        if cf == CF_UNICODETEXT.0 {
            let bytes = unsafe {
                std::slice::from_raw_parts(
                    self.text_utf16.as_ptr() as *const u8,
                    self.text_utf16.len() * std::mem::size_of::<u16>(),
                )
            };
            return bytes_to_stgmedium(bytes);
        }
        if cf == cf_html() {
            if let Some(b) = &self.html_bytes {
                return bytes_to_stgmedium(b);
            }
        }
        if cf == cf_rtf() {
            if let Some(b) = &self.rtf_bytes {
                return bytes_to_stgmedium(b);
            }
        }
        Err(WinError::from_hresult(DV_E_FORMATETC))
    }
}

#[allow(non_snake_case)]
impl IDataObject_Impl for RichDataObject_Impl {
    fn GetData(&self, pformatetc: *const FORMATETC) -> windows::core::Result<STGMEDIUM> {
        if let Some(cf) = self.supported_format(pformatetc) {
            return self.alloc_for(cf);
        }

        // Shell 注入的私有格式（DragImageBits 等）：按 cfFormat + tymed 匹配存储项。
        // 必须**深拷贝** HGLOBAL 后返回：pUnkForRelease=None 时接收方会 GlobalFree 该句柄，
        // 浅拷贝会导致接收方释放后我们 StoredEntry::drop 再 ReleaseStgMedium，堆双重释放 → 崩溃。
        let req = unsafe {
            match pformatetc.as_ref() {
                Some(f) => *f,
                None => return Err(WinError::from_hresult(DV_E_FORMATETC)),
            }
        };
        let extras = self
            .extras
            .lock()
            .map_err(|_| WinError::from_hresult(E_NOTIMPL))?;
        for entry in extras.iter() {
            if entry.format.cfFormat == req.cfFormat
                && (entry.format.tymed & req.tymed) != 0
                && entry.format.dwAspect == req.dwAspect
            {
                if entry.medium.tymed == TYMED_HGLOBAL.0 as u32 {
                    return unsafe { clone_hglobal_medium(&entry.medium) };
                }
                return Err(WinError::from_hresult(DV_E_FORMATETC));
            }
        }
        Err(WinError::from_hresult(DV_E_FORMATETC))
    }

    fn GetDataHere(
        &self,
        _pformatetc: *const FORMATETC,
        _pmedium: *mut STGMEDIUM,
    ) -> windows::core::Result<()> {
        Err(WinError::from_hresult(E_NOTIMPL))
    }

    fn QueryGetData(&self, pformatetc: *const FORMATETC) -> HRESULT {
        if self.supported_format(pformatetc).is_some() {
            return S_OK;
        }
        let Some(req) = (unsafe { pformatetc.as_ref() }) else {
            return DV_E_FORMATETC;
        };
        if let Ok(extras) = self.extras.lock() {
            for entry in extras.iter() {
                if entry.format.cfFormat == req.cfFormat && entry.format.dwAspect == req.dwAspect {
                    return S_OK;
                }
            }
        }
        DV_E_FORMATETC
    }

    fn GetCanonicalFormatEtc(
        &self,
        _pformatectin: *const FORMATETC,
        pformatetcout: *mut FORMATETC,
    ) -> HRESULT {
        unsafe { (*pformatetcout).ptd = std::ptr::null_mut() };
        E_NOTIMPL
    }

    fn SetData(
        &self,
        pformatetc: *const FORMATETC,
        pmedium: *const STGMEDIUM,
        frelease: BOOL,
    ) -> windows::core::Result<()> {
        // Shell helper 总是 fRelease=TRUE：把 medium 所有权转给我们，由 StoredEntry::drop 释放。
        // fRelease=FALSE 极少见，简单起见拒绝（Shell helper 不会走这条）。
        if !frelease.as_bool() {
            return Err(WinError::from_hresult(E_NOTIMPL));
        }
        let format = unsafe {
            match pformatetc.as_ref() {
                Some(f) => *f,
                None => return Err(WinError::from_hresult(E_NOTIMPL)),
            }
        };
        let medium = unsafe {
            match pmedium.as_ref() {
                Some(m) => std::ptr::read(m),
                None => return Err(WinError::from_hresult(E_NOTIMPL)),
            }
        };
        let mut extras = self
            .extras
            .lock()
            .map_err(|_| WinError::from_hresult(E_NOTIMPL))?;
        // 同格式覆盖：先删旧的（Drop 会 ReleaseStgMedium）。
        extras.retain(|e| {
            !(e.format.cfFormat == format.cfFormat && e.format.dwAspect == format.dwAspect)
        });
        extras.push(StoredEntry { format, medium });
        Ok(())
    }

    fn EnumFormatEtc(&self, _dwdirection: u32) -> windows::core::Result<IEnumFORMATETC> {
        // 不实现枚举：多数接收方先 QueryGetData 探测，不依赖 enumerator。
        Err(WinError::from_hresult(E_NOTIMPL))
    }

    fn DAdvise(
        &self,
        _pformatetc: *const FORMATETC,
        _advf: u32,
        _padvsink: Ref<'_, IAdviseSink>,
    ) -> windows::core::Result<u32> {
        Err(WinError::from_hresult(OLE_E_ADVISENOTSUPPORTED))
    }

    fn DUnadvise(&self, _dwconnection: u32) -> windows::core::Result<()> {
        Err(WinError::from_hresult(OLE_E_ADVISENOTSUPPORTED))
    }

    fn EnumDAdvise(&self) -> windows::core::Result<IEnumSTATDATA> {
        Err(WinError::from_hresult(OLE_E_ADVISENOTSUPPORTED))
    }
}

#[implement(IDropSource)]
struct DropSource;

#[allow(non_snake_case)]
impl IDropSource_Impl for DropSource_Impl {
    fn QueryContinueDrag(&self, fescapepressed: BOOL, grfkeystate: MODIFIERKEYS_FLAGS) -> HRESULT {
        if fescapepressed.as_bool() {
            DRAGDROP_S_CANCEL
        } else if (grfkeystate & MK_LBUTTON) == MODIFIERKEYS_FLAGS(0) {
            DRAGDROP_S_DROP
        } else {
            S_OK
        }
    }

    fn GiveFeedback(&self, _dweffect: DROPEFFECT) -> HRESULT {
        DRAGDROP_S_USEDEFAULTCURSORS
    }
}

/// 启动一次文本 drag-out（plain + 可选 html / rtf）。阻塞至 drop 完成；
/// 调用方必须在 Tauri 主线程上跑。
pub fn start_drag_text(
    window: &WebviewWindow,
    plain: &str,
    html: Option<&str>,
    rtf: Option<&str>,
    _preview_png: Option<Vec<u8>>,
) -> Result<()> {
    if plain.is_empty() {
        return Err(AppError::Clipboard("drag-out: empty text".to_string()));
    }

    ensure_ole_init();
    super::windows_ghost::install_for_window(window);

    let data_object: IDataObject = RichDataObject::new(plain, html, rtf).into();
    drag_copy(&data_object)
}

/// 文件和文本只允许复制，用户取消拖动也算正常结束。
fn drag_copy(data_object: &IDataObject) -> Result<()> {
    let drop_source: IDropSource = DropSource.into();
    let mut out = DROPEFFECT::default();
    unsafe { DoDragDrop(data_object, &drop_source, DROPEFFECT_COPY, &mut out) }
        .ok()
        .map_err(|err| AppError::Clipboard(err.to_string()))
}

/// 使用 Shell 的数据对象，保留资源管理器和第三方接收方需要的文件格式。
pub fn start_drag_files(
    window: &WebviewWindow,
    paths: Vec<PathBuf>,
    preview_png: Option<Vec<u8>>,
) -> Result<()> {
    ensure_ole_init();
    super::windows_ghost::install_for_window(window);

    let data = file_data_object(&paths)?;
    if let Some(bytes) = preview_png {
        if let Err(err) = set_drag_preview(&data, &bytes) {
            log::debug!("drag preview unavailable: {err}");
        }
    }
    drag_copy(&data)
}

/// Shell 在创建数组时复制 PIDL。中途解析失败时也必须释放之前分配的列表。
fn file_data_object(paths: &[PathBuf]) -> anyhow::Result<IDataObject> {
    use windows::Win32::System::Com::CoTaskMemFree;
    use windows::Win32::UI::Shell::{
        BHID_DataObject, Common::ITEMIDLIST, SHCreateShellItemArrayFromIDLists, SHParseDisplayName,
    };

    struct Pidl(*mut ITEMIDLIST);
    impl Drop for Pidl {
        fn drop(&mut self) {
            unsafe { CoTaskMemFree(Some(self.0.cast())) };
        }
    }

    let mut ids = Vec::with_capacity(paths.len());
    for path in paths {
        let absolute = std::path::absolute(path)?;
        let wide: Vec<_> = absolute.as_os_str().encode_wide().chain(once(0)).collect();
        let mut id = std::ptr::null_mut();
        unsafe { SHParseDisplayName(PCWSTR(wide.as_ptr()), None, &mut id, 0, None)? };
        ids.push(Pidl(id));
    }

    let pointers: Vec<_> = ids.iter().map(|id| id.0.cast_const()).collect();
    unsafe {
        let items = SHCreateShellItemArrayFromIDLists(&pointers)?;
        Ok(items.BindToHandler(None, &BHID_DataObject)?)
    }
}

/// Shell 预览要求预乘透明度的 BGRA 像素。成功后位图所有权交给拖拽助手。
fn set_drag_preview(data: &IDataObject, bytes: &[u8]) -> anyhow::Result<()> {
    use windows::Win32::Foundation::SIZE;
    use windows::Win32::Graphics::Gdi::{CreateBitmap, DeleteObject};
    use windows::Win32::System::Com::{CoCreateInstance, CLSCTX_INPROC_SERVER};
    use windows::Win32::UI::Shell::{CLSID_DragDropHelper, IDragSourceHelper, SHDRAGIMAGE};

    let mut pixels =
        image::load_from_memory_with_format(bytes, image::ImageFormat::Png)?.into_rgba8();
    for pixel in pixels.pixels_mut() {
        let [r, g, b, a] = pixel.0;
        let scale = |c: u8| ((u16::from(c) * u16::from(a) + 127) / 255) as u8;
        pixel.0 = [scale(b), scale(g), scale(r), a];
    }
    let size = SIZE {
        cx: pixels.width().try_into()?,
        cy: pixels.height().try_into()?,
    };
    unsafe {
        let helper: IDragSourceHelper =
            CoCreateInstance(&CLSID_DragDropHelper, None, CLSCTX_INPROC_SERVER)?;
        let bitmap = CreateBitmap(size.cx, size.cy, 1, 32, Some(pixels.as_ptr().cast()));
        anyhow::ensure!(!bitmap.is_invalid(), "could not create drag bitmap");
        let preview = SHDRAGIMAGE {
            sizeDragImage: size,
            hbmpDragImage: bitmap,
            ..Default::default()
        };
        if let Err(err) = helper.InitializeFromBitmap(&preview, data) {
            let _ = DeleteObject(bitmap.into());
            return Err(err.into());
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use windows::Win32::System::Ole::{OleUninitialize, CF_HDROP};
    use windows::Win32::UI::Shell::{DragQueryFileW, HDROP};

    #[test]
    fn shell_drag_keeps_unicode_paths_and_file_order() {
        unsafe { OleInitialize(None).unwrap() };
        {
            let dir = tempfile::tempdir().unwrap();
            let paths = [
                dir.path().join("文件 一.txt"),
                dir.path().join("second.txt"),
            ];
            for path in &paths {
                std::fs::write(path, []).unwrap();
            }
            let data = file_data_object(&paths).unwrap();
            assert!(set_drag_preview(&data, b"invalid").is_err());
            set_drag_preview(&data, include_bytes!("../../assets/logo.png")).unwrap();
            let format = FORMATETC {
                cfFormat: CF_HDROP.0,
                dwAspect: DVASPECT_CONTENT.0,
                lindex: -1,
                tymed: TYMED_HGLOBAL.0 as u32,
                ..Default::default()
            };
            unsafe {
                let mut medium = data.GetData(&format).unwrap();
                let drop = HDROP(medium.u.hGlobal.0);
                assert_eq!(DragQueryFileW(drop, u32::MAX, None), 2);
                for (index, path) in paths.iter().enumerate() {
                    let mut buffer = [0u16; 1024];
                    let len = DragQueryFileW(drop, index as u32, Some(&mut buffer));
                    let received = String::from_utf16(&buffer[..len as usize]).unwrap();
                    assert_eq!(
                        std::fs::canonicalize(received).unwrap(),
                        path.canonicalize().unwrap()
                    );
                }
                ReleaseStgMedium(&mut medium);
            }
            assert!(file_data_object(&[paths[0].clone(), dir.path().join("missing.txt")]).is_err());
        }
        unsafe { OleUninitialize() };
    }
}
