/// <reference types="vite/client" />

declare const __APP_VERSION__: string;

interface ImportMetaEnv {
  readonly MODE: string;
  readonly VITE_API_BACKEND?: string;
  readonly VITE_API_TARGET?: string;
}

declare module 'virtual:feast-legacy-css' {
  const stylesheet: string;
  export default stylesheet;
}

declare module 'virtual:feast-legacy-qrcode' {
  interface QrCode {
    addData(value: string): void;
    make(): void;
    getModuleCount(): number;
    isDark(row: number, column: number): boolean;
  }
  const createQrCode: (typeNumber: number, errorCorrectionLevel: string) => QrCode;
  export default createQrCode;
}
