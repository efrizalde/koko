// Size label for pick rows and held files: "512 B", "12 KB", "1.4 MB", "2.5 GB".
// Promote at 1023.5 KB and 1023.95 MB: rounding there would read "1024 KB"
// or "1024.0 MB" for a file just under the next unit, so that size takes
// the next unit as "1.0 MB" or "1.0 GB".

export const formatSize = (bytes: number) => bytes < 1024 ? `${bytes} B` : bytes < 1023.5 * 1024 ? `${Math.round(bytes / 1024)} KB` : bytes < 1023.95 * 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(1)} MB` : `${(bytes / 1024 / 1024 / 1024).toFixed(1)} GB`
