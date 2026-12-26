import { defineConfig } from 'vitest/config';
// тесты используют одну базу, поэтому файлы идут по очереди
export default defineConfig({ test: { fileParallelism: false, testTimeout: 60_000, hookTimeout: 60_000 } });
