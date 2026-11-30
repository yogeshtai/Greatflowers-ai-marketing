import type { ProjectConfig } from "./projects/index.js";

const REQUEST_TIMEOUT_MS = 30_000;

type Json = Record<string, any>;

// Every project's storefront runs the same admin API; only the URL and login differ.
function config(project: ProjectConfig) {
  const baseUrl = project.env("GF_ADMIN_API_URL")?.replace(/\/+$/, "");
  const email = project.env("GF_ADMIN_EMAIL");
  const password = project.env("GF_ADMIN_PASSWORD");
  if (!baseUrl || !email || !password) {
    const [url, user, secret] = ["GF_ADMIN_API_URL", "GF_ADMIN_EMAIL", "GF_ADMIN_PASSWORD"].map(project.envName);
    throw new Error(`${url}, ${user} and ${secret} must be set`);
  }
  return { baseUrl, email, password };
}

export const gfApiHost = (project: ProjectConfig) => new URL(config(project).baseUrl).host;

async function http(url: string, init: RequestInit & { headers?: Record<string, string> } = {}) {
  const res = await fetch(url, {
    ...init,
    headers: { Accept: "application/json", ...init.headers },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  const text = await res.text();
  let body: any = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = text;
  }
  if (!res.ok) {
    const message = (body && typeof body === "object" && body.message) || (typeof body === "string" ? body.slice(0, 200) : "request failed");
    throw new Error(`GF API ${init.method ?? "GET"} ${new URL(url).pathname} -> ${res.status}: ${message}`);
  }
  return body;
}

export async function gfLogin(project: ProjectConfig): Promise<string> {
  const { baseUrl, email, password } = config(project);
  const body = await http(`${baseUrl}/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email, password }),
  });
  if (!body?.access_token) throw new Error("GF API login returned no access_token");
  return body.access_token;
}

export type GfClient = ReturnType<typeof createGfClient>;

export function createGfClient(project: ProjectConfig, token: string) {
  const { baseUrl } = config(project);
  const auth = { Authorization: `Bearer ${token}` };
  const get = (path: string, params: Record<string, string | number> = {}) => {
    const qs = new URLSearchParams(Object.entries(params).map(([k, v]) => [k, String(v)])).toString();
    return http(`${baseUrl}${path}${qs ? `?${qs}` : ""}`, { headers: auth });
  };
  const rows = (body: any): Json[] => (Array.isArray(body) ? body : Array.isArray(body?.data) ? body.data : body?.data?.data ?? []);
  const lastPageOf = (body: any, page: number) => Number(body?.last_page ?? body?.data?.last_page ?? body?.meta?.last_page ?? page);
  const approvedProducts = { status: 1, is_approved: 1 };
  // Fetches up to `wanted` rows. When the project's admin API caps the page size below that, it
  // walks the pages instead; otherwise it sends the single request it always has.
  const list = async (path: string, params: (paginate: number) => Record<string, string | number>, wanted: number): Promise<Json[]> => {
    const maxPage = project.adminApiMaxPageSize;
    if (!maxPage || wanted <= maxPage) return rows(await get(path, params(wanted)));
    const all: Json[] = [];
    for (let page = 1; ; page++) {
      const body = await get(path, { ...params(maxPage), page });
      const batch = rows(body);
      all.push(...batch);
      const lastPage = lastPageOf(body, page);
      if (!batch.length || page >= lastPage || all.length >= wanted) break;
    }
    return all.slice(0, wanted);
  };

  return {
    async listBlogs() {
      return list("/blog", (paginate) => ({ paginate }), 500);
    },
    async listWikis() {
      return list("/wiki", (paginate) => ({ paginate }), 500);
    },
    async listArticles() {
      return list("/article", (paginate) => ({ paginate }), 500);
    },
    async listArticleTopics() {
      return rows(await get("/article-topic/options"));
    },
    async listBlogCategories() {
      return list("/category", (paginate) => ({ type: "post", paginate }), 200);
    },
    async searchProducts(search: string, limit = 10) {
      return list("/product", (paginate) => ({ ...approvedProducts, paginate, ...(search ? { search } : {}) }), limit);
    },
    async listApprovedProducts(): Promise<Json[]> {
      const products = new Map<unknown, Json>();
      const paginate = Math.min(project.adminApiMaxPageSize ?? 100, 100);
      for (let page = 1; ; page++) {
        const body = await get("/product", { ...approvedProducts, paginate, page });
        const batch = rows(body);
        const previousSize = products.size;
        for (const product of batch) products.set(product.id, product);
        if (page >= lastPageOf(body, page)) return [...products.values()];
        if (products.size === previousSize) throw new Error("Catalog pagination stopped returning new products");
      }
    },
    async uploadAttachment(file: Buffer, fileName: string, mimeType: string): Promise<number> {
      const form = new FormData();
      form.append("attachments[]", new Blob([new Uint8Array(file)], { type: mimeType }), fileName);
      const body = await http(`${baseUrl}/attachment`, { method: "POST", headers: auth, body: form });
      const id = Array.isArray(body) ? body[0]?.id : body?.id ?? body?.data?.[0]?.id;
      if (!id) throw new Error("GF API attachment upload returned no id");
      return Number(id);
    },
    async createBlog(payload: Json) {
      return http(`${baseUrl}/blog`, {
        method: "POST",
        headers: { ...auth, "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
    },
    async createWiki(payload: Json) {
      return http(`${baseUrl}/wiki`, {
        method: "POST",
        headers: { ...auth, "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
    },
    async updateWiki(id: number, payload: Json) {
      return http(`${baseUrl}/wiki/${id}`, {
        method: "PUT",
        headers: { ...auth, "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
    },
    async createArticle(payload: Json) {
      return http(`${baseUrl}/article`, {
        method: "POST",
        headers: { ...auth, "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
    },
    async setBlogStatus(id: number, status: 0 | 1) {
      return http(`${baseUrl}/blog/${id}/${status}`, { method: "PUT", headers: auth });
    },
    async setWikiStatus(id: number, status: 0 | 1) {
      return http(`${baseUrl}/wiki/${id}/${status}`, { method: "PUT", headers: auth });
    },
    async setArticleStatus(id: number, status: 0 | 1) {
      return http(`${baseUrl}/article/${id}/${status}`, { method: "PUT", headers: auth });
    },
  };
}

export async function withGfClient<T>(project: ProjectConfig, fn: (client: GfClient) => Promise<T>): Promise<T> {
  return fn(createGfClient(project, await gfLogin(project)));
}
