/** NEXT_PUBLIC_WORKER_URL, read once. `undefined` means Static_Only_Mode. */
const raw = process.env.NEXT_PUBLIC_WORKER_URL;

export const workerBaseUrl: string | undefined = raw === undefined || raw === "" ? undefined : raw;
