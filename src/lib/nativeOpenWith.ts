import { requireOptionalNativeModule } from "expo";

interface NativeOpenWithModule {
  openWithChooserAsync(
    contentUri: string,
    mimeType: string,
    title: string,
  ): Promise<void>;
}

const nativeOpenWith =
  requireOptionalNativeModule<NativeOpenWithModule>("OpenWith");

export function getNativeOpenWithModule(): NativeOpenWithModule | null {
  return nativeOpenWith;
}