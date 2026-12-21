/** `heic-decode` ships no types. Only what the size check reads is declared. */
declare module 'heic-decode' {
  const decode: {
    all(input: {
      buffer: Uint8Array;
    }): Promise<{ width: number; height: number }[] & { dispose(): void }>;
  };
  export default decode;
}
