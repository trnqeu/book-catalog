import { readSecret, resolveApiUrl } from "./config.js";

const API_URL = resolveApiUrl(process.env.EBLIOTEQUE_API_URL);
const GOOGLE_URL = "https://www.googleapis.com/books/v1/volumes";

export interface CatalogBook {
  id: number;
  title: string;
  author: string;
  format: string;
  publishingHouse: string | null;
  language: string | null;
  publishedDate: string | null;
  coverUrl: string | null;
}

export interface NewBook {
  title: string;
  author: string;
  format: "Ebook" | "Cartaceo";
  publishingHouse?: string;
  language?: string;
  googleBooksId?: string;
}

export interface EditionQuery {
  isbn?: string;
  title?: string;
  author?: string;
  publisher?: string;
}

/** fetch that never follows redirects, so credentials can't travel elsewhere. */
async function request(url: string, timeoutMs: number, init: RequestInit = {}): Promise<Response> {
  return fetch(url, { ...init, redirect: "error", signal: AbortSignal.timeout(timeoutMs) });
}

// Only the fields Claude needs. Descriptions are left out on purpose: long
// third-party text that has no use here.
function summarize(book: CatalogBook) {
  const { id, title, author, format, publishingHouse, language, publishedDate } = book;
  return { id, title, author, format, publishingHouse, language, publishedDate };
}

export async function searchCatalog(query: string) {
  const res = await request(`${API_URL}/api/catalog?limit=10&search=${encodeURIComponent(query)}`, 15_000);
  if (!res.ok) throw new Error(`Catalog search failed: HTTP ${res.status}`);
  const body = (await res.json()) as { data: CatalogBook[]; pagination: { total: number } };
  return { total: body.pagination.total, books: body.data.map(summarize) };
}

export function buildGoogleQuery({ isbn, title, author, publisher }: EditionQuery): string {
  if (isbn) return `isbn:${isbn.replace(/[^0-9Xx]/g, "")}`;
  if (!title) throw new Error("Give an ISBN or a title");
  const quoted = (value: string) => `"${value.replace(/"/g, " ").trim()}"`;
  return [
    `intitle:${quoted(title)}`,
    author && `inauthor:${quoted(author)}`,
    publisher && `inpublisher:${quoted(publisher)}`,
  ].filter(Boolean).join(" ");
}

export async function lookupEdition(query: EditionQuery) {
  const key = readSecret("google-books-key");
  if (!key) {
    throw new Error(
      "No Google Books key configured (~/.config/eblioteque-mcp/google-books-key). " +
      "The book can still be added without googleBooksId.",
    );
  }
  const params = new URLSearchParams({ q: buildGoogleQuery(query), maxResults: "5", printType: "books" });
  const res = await request(`${GOOGLE_URL}?${params}`, 15_000, { headers: { "X-Goog-Api-Key": key } });
  if (!res.ok) throw new Error(`Google Books search failed: HTTP ${res.status}`);
  const body = (await res.json()) as { items?: any[] };
  return (body.items ?? []).map(({ id, volumeInfo: v = {}, saleInfo }) => ({
    googleBooksId: id,
    title: v.title,
    subtitle: v.subtitle,
    authors: v.authors,
    publisher: v.publisher,
    publishedDate: v.publishedDate,
    language: v.language,
    isbn: v.industryIdentifiers?.map((i: { identifier: string }) => i.identifier),
    isEbook: saleInfo?.isEbook,
    hasCover: Boolean(v.imageLinks),
  }));
}

export async function addBook(book: NewBook) {
  const token = readSecret("token");
  if (!token) throw new Error("No token configured: run `npm run create-token` in book-catalog/mcp");

  let res: Response;
  try {
    // The API answers only after fetching cover, embedding and first edition.
    res = await request(`${API_URL}/api/books`, 95_000, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify(book),
    });
  } catch {
    throw new Error("No answer from the API. The book may have been saved: use search_catalog before retrying.");
  }

  const body = (await res.json().catch(() => ({}))) as { id?: number; error?: string; existingId?: number };
  if (res.status === 409) {
    return { added: false, reason: "Already in the catalog", url: bookUrl(body.existingId) };
  }
  if (res.status === 401 || res.status === 403) {
    throw new Error("The API refused the token: check BOOK_INGEST_TOKEN_HASH on the server");
  }
  if (res.status >= 500 && !body.error) {
    throw new Error(`HTTP ${res.status}. The book may have been saved: use search_catalog before retrying.`);
  }
  if (!res.ok || !body.id) throw new Error(`Book not added: ${body.error ?? `HTTP ${res.status}`}`);

  // The POST answer predates cover and edition data: read the record again.
  const saved = await request(`${API_URL}/app/books/${body.id}`, 15_000)
    .then((r) => (r.ok ? (r.json() as Promise<CatalogBook>) : null))
    .catch(() => null);
  return {
    added: true,
    url: bookUrl(body.id),
    ...(saved && { book: summarize(saved), hasCover: Boolean(saved.coverUrl) }),
  };
}

function bookUrl(id: number | undefined): string {
  return `https://trnq.eu/projects/eblioteque/book?id=${id}`;
}
