import crypto from 'crypto';

// Rules for POST /api/books, kept free of Express/Prisma so they can be
// tested on their own. Two kinds of client reach that route:
// - the admin panel (JWT), which may set every field;
// - the ingest token (used by the MCP server in /mcp), which can only add
//   books and may not supply free-form descriptions or cover URLs.

export const BOOK_FORMATS = ['Ebook', 'Cartaceo'] as const;

const MAX_LENGTHS = {
    title: 500,
    author: 500,
    publishingHouse: 200,
    language: 20,
    description: 20_000,
    coverUrl: 2048,
} as const;

type TextField = keyof typeof MAX_LENGTHS;

export interface NewBookInput {
    title: string;
    author: string;
    format: string;
    publishingHouse?: string;
    language?: string;
    description?: string;
    coverUrl?: string;
    googleBooksId?: string;
}

export class InvalidBookError extends Error {}

/** True only when a hash is configured and the token matches it. */
export function isIngestToken(token: string, expectedHash: string | undefined): boolean {
    const hash = (expectedHash ?? '').trim();
    if (!/^[0-9a-f]{64}$/i.test(hash)) return false;
    const actual = crypto.createHash('sha256').update(token).digest();
    return crypto.timingSafeEqual(actual, Buffer.from(hash, 'hex'));
}

/** Validates a request body; unknown fields are dropped. */
export function parseNewBook(body: unknown, isIngest: boolean): NewBookInput {
    if (typeof body !== 'object' || body === null || Array.isArray(body)) {
        throw new InvalidBookError('Request body must be a JSON object');
    }
    const raw = body as Record<string, unknown>;

    const text = (field: TextField): string | undefined => {
        const value = raw[field];
        if (value === undefined || value === null) return undefined;
        if (typeof value !== 'string') throw new InvalidBookError(`${field} must be a string`);
        const trimmed = value.trim();
        if (trimmed.length > MAX_LENGTHS[field]) {
            throw new InvalidBookError(`${field} is longer than ${MAX_LENGTHS[field]} characters`);
        }
        return trimmed;
    };

    const title = text('title');
    if (!title) throw new InvalidBookError('Title is mandatory');

    const author = text('author') ?? '';
    if (isIngest && !author) throw new InvalidBookError('Author is mandatory');

    const format = raw.format || 'Ebook';
    if (!BOOK_FORMATS.some(allowed => allowed === format)) {
        throw new InvalidBookError(`format must be one of: ${BOOK_FORMATS.join(', ')}`);
    }

    if (isIngest) {
        for (const field of ['coverUrl', 'description']) {
            if (raw[field] !== undefined) {
                throw new InvalidBookError(`${field} cannot be set with the ingest token`);
            }
        }
    }

    const book: NewBookInput = { title, author, format: String(format) };
    for (const field of ['publishingHouse', 'language', 'description', 'coverUrl'] as const) {
        const value = text(field);
        if (value !== undefined) book[field] = value;
    }

    if (raw.googleBooksId !== undefined) {
        if (typeof raw.googleBooksId !== 'string' || !/^[A-Za-z0-9_-]{12}$/.test(raw.googleBooksId)) {
            throw new InvalidBookError('googleBooksId is not a valid Google Books volume ID');
        }
        book.googleBooksId = raw.googleBooksId;
    }
    return book;
}

function normalize(value: string): string {
    return value
        .normalize('NFKD')
        .replace(/\p{M}/gu, '')
        .toLowerCase()
        .replace(/[^\p{L}\p{N}]+/gu, ' ')
        .trim();
}

/**
 * Key under which two records count as the same book. Only "(... Edition)"
 * notes are ignored: other parentheses, such as "(Vol. 2)", tell books
 * apart. Author words are sorted so "Tolstoj, Lev" equals "Lev Tolstoj".
 */
export function duplicateKey(book: { title: string; author: string; format: string }): string {
    const title = book.title.replace(/[([][^)\]]*\b(edition|edizione)\b[^)\]]*[)\]]/gi, ' ');
    const author = normalize(book.author).split(' ').sort().join(' ');
    return [normalize(title), author, normalize(book.format)].join('|');
}
