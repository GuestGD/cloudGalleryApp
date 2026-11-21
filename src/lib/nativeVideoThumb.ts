import { requireOptionalNativeModule } from "expo";

interface NativeVideoThumbModule {
  getLocalVideoThumbnailAsync(
    sourceUri: string,
    cacheKey: string,
    maxSize: number,
    quality: number,
  ): Promise<string | null>;
  pruneThumbnailCacheAsync(): Promise<void>;
}

const nativeVideoThumb =
  requireOptionalNativeModule<NativeVideoThumbModule>("VideoThumb");

export function getNativeVideoThumbModule(): NativeVideoThumbModule | null {
  return nativeVideoThumb;
}
