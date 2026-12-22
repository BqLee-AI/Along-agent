declare module 'jpeg-js' {
  export interface RawImageData<T> {
    width: number;
    height: number;
    data: T;
  }
  export function decode(
    jpegData: Uint8Array | Buffer,
    opts?: {
      useTArray?: boolean;
      colorTransform?: boolean;
      formatAsRGBA?: boolean;
      tolerantDecoding?: boolean;
      maxResolutionInMP?: number;
      maxMemoryUsageInMB?: number;
    },
  ): RawImageData<Uint8Array>;
  export function encode(
    imgData: RawImageData<Uint8Array | Buffer>,
    quality?: number,
  ): { data: Buffer; width: number; height: number };
}

declare module 'pngjs' {
  export interface PNGWithMetadata {
    width: number;
    height: number;
    data: Buffer;
  }
  export class PNG {
    width: number;
    height: number;
    data: Buffer;
    constructor(options?: { width?: number; height?: number });
    static sync: {
      read(buffer: Buffer): PNGWithMetadata;
      write(png: { width: number; height: number; data: Uint8Array | Buffer }): Buffer;
    };
  }
}
