// 注释中文
/* 块注释中文 */
export function Search() {
  return <input placeholder="搜索任务" />;
}

export function onFail() {
  toast.error("上传失败");
}

export function onDelete() {
  return confirm({ title: "确认删除？" });
}

export function UpdateNote({ v }: { v: string }) {
  return <p>已更新到 {v}</p>;
}

export function isRunning(s: string) {
  if (s === "运行中") return true;
  return false;
}

export const COUNTS = { "已完成": 1 };
