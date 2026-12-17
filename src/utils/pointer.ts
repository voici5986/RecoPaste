/**
 * 判断指针是否落在元素当前可见的区域内，包含 viewport 与滚动/裁剪祖先的边界。
 */
export function isPointerInsideVisibleElement(
  element: HTMLElement,
  clientX: number,
  clientY: number,
) {
  const rect = element.getBoundingClientRect();
  const viewportWidth =
    window.innerWidth || document.documentElement.clientWidth;
  const viewportHeight =
    window.innerHeight || document.documentElement.clientHeight;
  let left = Math.max(rect.left, 0);
  let top = Math.max(rect.top, 0);
  let right = Math.min(rect.right, viewportWidth);
  let bottom = Math.min(rect.bottom, viewportHeight);

  for (
    let ancestor = element.parentElement;
    ancestor && ancestor !== document.documentElement;
    ancestor = ancestor.parentElement
  ) {
    const style = window.getComputedStyle(ancestor);
    const ancestorRect = ancestor.getBoundingClientRect();
    const clipLeft = ancestorRect.left + ancestor.clientLeft;
    const clipTop = ancestorRect.top + ancestor.clientTop;

    if (clipsOverflow(style.overflowX)) {
      left = Math.max(left, clipLeft);
      right = Math.min(right, clipLeft + ancestor.clientWidth);
    }

    if (clipsOverflow(style.overflowY)) {
      top = Math.max(top, clipTop);
      bottom = Math.min(bottom, clipTop + ancestor.clientHeight);
    }
  }

  return (
    clientX >= left && clientX < right && clientY >= top && clientY < bottom
  );
}

function clipsOverflow(value: string) {
  return value !== "" && value !== "visible";
}
