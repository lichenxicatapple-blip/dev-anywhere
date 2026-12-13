import { create } from "zustand";

const database = "dev-anywhere-voice";
const collection = "samples";
const key = "speaker";
type Action = "load" | "delete" | "save";
function transact(action: Action, sample?: Uint8Array): Promise<Uint8Array | undefined> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(database, 1);
    request.onupgradeneeded = () => request.result.createObjectStore(collection);
    request.onerror = () => reject(request.error);
    let blocked = false;
    request.onblocked = () => {
      blocked = true;
      reject(new Error("录音存储不可用"));
    };
    request.onsuccess = () => {
      const db = request.result;
      if (blocked) {
        db.close();
        return;
      }
      try {
        const tx = db.transaction(collection, action === "load" ? "readonly" : "readwrite");
        const store = tx.objectStore(collection);
        const op =
          action === "load"
            ? store.get(key)
            : action === "save"
              ? store.put(sample, key)
              : store.delete(key);
        tx.oncomplete = () => resolve(op.result instanceof Uint8Array ? op.result : undefined);
        tx.onabort = () => reject(tx.error);
      } catch (error) {
        reject(error);
      } finally {
        db.close();
      }
    };
  });
}
interface Profile {
  saved: boolean;
  notice: string;
}
export const useSpeakerProfile = create<Profile>(() => ({
  saved: false,
  notice: "",
}));

let revision = 0;
export async function loadSpeakerSample() {
  const current = revision;
  try {
    const sample = await transact("load");
    if (current !== revision) return;
    const valid =
      sample && sample.length >= 96000 && sample.length <= 320000 && sample.length % 2 === 0;
    useSpeakerProfile.setState({ saved: Boolean(valid) });
    return valid ? sample : undefined;
  } catch {
    return undefined;
  }
}
export async function hasSpeakerSample() {
  const sample = await loadSpeakerSample();
  sample?.fill(0);
  return Boolean(sample);
}
export async function deleteSpeakerSample() {
  ++revision;
  try {
    await transact("delete");
    useSpeakerProfile.setState({
      saved: false,
      notice: "",
    });
  } catch {
    useSpeakerProfile.setState({ notice: "删除失败，请检查浏览器存储权限。" });
  }
}
export async function saveSpeakerSample(sample: Uint8Array) {
  const current = revision;
  try {
    await transact("save", sample);
    if (current !== revision) return false;
    ++revision;
    useSpeakerProfile.setState({ saved: true, notice: "" });
    return true;
  } catch {
    return false;
  }
}
