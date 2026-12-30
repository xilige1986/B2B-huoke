/** 卖家产品资料读写：统一存 SQLite meta，未保存过时兼容 .env 的 SELLER_PRODUCTS */
// eslint-disable-next-line @typescript-eslint/no-var-requires
const store = require('../../server/lead-store');

export function getSellerProducts(): string {
  return String(store.getSellerProducts() || '').trim();
}

export function setSellerProducts(products: string): string {
  return String(store.setSellerProducts(products) || '').trim();
}

export function getSellerProductsUpdatedAt(): string | null {
  return store.getSellerProductsUpdatedAt() || null;
}
