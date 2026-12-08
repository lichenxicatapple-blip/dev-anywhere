export function encodeContentDisposition(
  disposition: "download" | "inline",
  fileName: string,
): string {
  const type = disposition === "download" ? "attachment" : "inline";
  const fallback =
    fileName
      .replace(/[^\x20-\x7e]/g, "_")
      .replace(/["\\/\r\n]/g, "_")
      .replace(/_+/g, "_")
      .trim() || "download";
  const encodedFileName = encodeURIComponent(fileName).replace(
    /['()*]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `${type}; filename="${fallback}"; filename*=UTF-8''${encodedFileName}`;
}
