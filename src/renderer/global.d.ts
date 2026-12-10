import type { OmpApi } from '../shared/ipc-channels';

export interface OmpNativeBridgePort {
  postMessage(message: string): void;
  addEventListener?(type: 'message', listener: (ev: { data: string }) => void): void;
  removeEventListener?(type: 'message', listener: (ev: { data: string }) => void): void;
  onmessage?: ((ev: { data: string }) => void) | null;
}

declare global {
  interface Window {
    omp: OmpApi;
    ompNative?: OmpNativeBridgePort;
    __OMP_ANDROID_SHELL__?: boolean;
    __ompOnBackPressed?: () => boolean;
  }
}

export {};
