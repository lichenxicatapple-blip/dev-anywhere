import { MacOsScreenSharingAdapter } from "./mac-helper.js";
import { WindowsDesktopAdapter } from "./windows-adapter.js";
import type { RemoteDesktopAdapter } from "./adapter.js";

export function createDesktopAdapter(platform = process.platform): RemoteDesktopAdapter {
  return platform === "win32" ? new WindowsDesktopAdapter() : new MacOsScreenSharingAdapter();
}
