import { loadContentCatalog, type ContentCatalog } from '../src/data/heroes.js';

/** Content is public, versioned data; bearer tokens and internal service keys are never attached. */
export class ContentCatalogClient {
  private readonly endpoint: string;

  constructor(accountApiUrl: string) {
    const base = new URL(accountApiUrl);
    if (base.protocol !== 'http:' && base.protocol !== 'https:') {
      throw new Error('角色配置接口必须使用 HTTP 或 HTTPS');
    }
    this.endpoint = `${accountApiUrl.replace(/\/$/, '')}/api/content/catalog`;
  }

  latest(): Promise<ContentCatalog> {
    // Fetching does not replace the global catalog: different rooms may pin different versions.
    return loadContentCatalog(this.endpoint);
  }
}
