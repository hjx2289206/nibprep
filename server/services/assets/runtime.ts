import { loadAssetStoreConfig, type AssetStoreConfig } from './config.js';
import { createAssetStore, type AssetStore } from './storage.js';

export interface AssetRuntime {
  config: AssetStoreConfig;
  store: AssetStore | null;
}

export function createAssetRuntime(env: NodeJS.ProcessEnv = process.env): AssetRuntime {
  const config = loadAssetStoreConfig(env);
  return {
    config,
    store: createAssetStore(config),
  };
}
