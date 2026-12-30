// Size label for pick rows and held files: "512 B", "12 KB", "1.4 MB".
// Promote at 1023.5 KB: rounding there would read "1024 KB" for a file
// just under 1 MB, so that size takes the next unit as "1.0 MB".

export const formatSize = (bytes: number) => bytes < 1024 ? `${bytes} B` : bytes < 1023.5 * 1024 ? `${Math.round(bytes / 1024)} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`
