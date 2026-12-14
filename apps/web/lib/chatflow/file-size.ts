const number = new Intl.NumberFormat('zh-CN', {
  maximumFractionDigits: 1,
  useGrouping: false,
});

export function formatWorkbenchFileSize(bytes: number): string {
  if (bytes >= 1024 ** 3) return `${number.format(bytes / 1024 ** 3)} GB`;
  if (bytes >= 1024 ** 2) return `${number.format(bytes / 1024 ** 2)} MB`;
  if (bytes >= 1024) return `${number.format(bytes / 1024)} KB`;
  return `${bytes} B`;
}
