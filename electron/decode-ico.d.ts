declare module 'decode-ico' {
  function decodeIco(bytes: Buffer): Array<{
    type: 'png' | 'bmp';
    data: Uint8Array;
    width: number;
    height: number;
  }>;
  export = decodeIco;
}
