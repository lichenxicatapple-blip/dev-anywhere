declare module "fs-native-extensions" {
  export function swap(from: string, to: string): Promise<void>;
  export function tryLock(fd: number): boolean;
}
