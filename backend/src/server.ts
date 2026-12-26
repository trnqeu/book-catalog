import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import rateLimit from 'express-rate-limit';
import crypto from 'crypto';
import path from 'path';
import jwt from 'jsonwebtoken';
import { PrismaClient } from '../prisma/generated/client'
import { PrismaPg } from '@prisma/adapter-pg'
import pg from 'pg';
import 'dotenv/config';
import swaggerUi from 'swagger-ui-express';
import swaggerJsdoc from 'swagger-jsdoc';
import axios from 'axios';
import EmbeddingService from './services/embeddingService';
import { downloadCover } from './lib/imageDownloader';
import { findFirstEditionYear } from './lib/firstEdition';
import { duplicateKey, InvalidBookError, isIngestToken, openLibraryCoverUrl, parseNewBook, type NewBookInput } from './lib/bookIngest';

const app = express();
const port = process.env.PORT || 3000;
if (!process.env.JWT_SECRET) {
    throw new Error("FATAL ERROR: JWT_SECRET is not defined")
}
const JWT_SECRET = process.env.JWT_SECRET;

// Swagger definition
const swaggerOptions = {
    definition: {
        openapi: '3.0.0',
        info: {
            title: 'Book Catalog API',
            version: '1.0.0',
            description: 'API for managing a book catalog',
        },
        components: {
            schemas: {
                Book: {
                    type: 'object',
                    properties: {
                        id: { type: 'integer' },
                        title: { type: 'string' },
                        author: { type: 'string' },
                        language: { type: 'string', nullable: true },
                        publishingHouse: { type: 'string', nullable: true },
                        format: { type: 'string', example: 'Ebook' },
                        publishedDate: {
                            type: 'string', nullable: true, example: '2011-01-10',
                            description: 'Publication date of the specific edition in the catalog (usually the e-book), from Google Books.',
                        },
                        firstPublishedYear: {
                            type: 'integer', nullable: true, example: 1819,
                            description: 'Year the work was first published, in any language or edition. Null when unknown.',
                        },
                        firstPublishedSource: {
                            type: 'string', nullable: true,
                            enum: ['openlibrary', 'wikidata', 'googlebooks', 'manual', 'not_found', null],
                            description: 'Origin of firstPublishedYear. "googlebooks": the catalog edition was older than any match. "not_found": looked up, nothing found. Null: not looked up yet.',
                        },
                        description: { type: 'string', nullable: true },
                        coverUrl: { type: 'string', nullable: true },
                        createdAt: { type: 'string', format: 'date-time' },
                    },
                },
                SimilarBook: {
                    allOf: [
                        { $ref: '#/components/schemas/Book' },
                        { type: 'object', properties: { similarity: { type: 'number', example: 0.82, description: 'Cosine similarity, 0–1' } } },
                    ],
                },
            },
            securitySchemes: {
                bearerAuth: {
                    type: 'http',
                    scheme: 'bearer',
                    bearerFormat: 'JWT',
                },
            },
        },
        security: [{
            bearerAuth: [],
        }],
    },
    apis: ["./src/server.ts"], // files containing annotations as above
};

const swaggerDocs = swaggerJsdoc(swaggerOptions);

// Database configuration
const connectionString = process.env.DATABASE_URL;
const pool = new pg.Pool({ connectionString });
const adapter = new PrismaPg(pool);
const prisma = new PrismaClient({ adapter });

app.use(helmet());

// CORS: restrict to known frontend origins via CORS_ORIGIN (comma-separated).
// Falls back to allow-all only when unset, with a loud warning, so local/dev
// setups keep working until this is configured explicitly.
const allowedOrigins = (process.env.CORS_ORIGIN || '')
    .split(',')
    .map(o => o.trim())
    .filter(Boolean);

if (allowedOrigins.length === 0) {
    console.warn('⚠️  CORS_ORIGIN is not set — accepting requests from any origin. Set CORS_ORIGIN to your frontend URL(s) before deploying publicly.');
}

const corsOptions: cors.CorsOptions = {
    origin: allowedOrigins.length === 0 ? true : allowedOrigins,
};

app.use(cors(corsOptions));
app.use(express.json());
// Serve static files from 'public' folder
// Use process.cwd() to be more robust against __dirname issues in some environments
const publicPath = path.join(process.cwd(), 'public');
// Cover images need a relaxed Cross-Origin-Resource-Policy (see below), so
// this MUST be mounted before the generic express.static(publicPath) below:
// that generic handler also matches /covers/*.jpg (it's a subfolder of
// public/) and would serve the file itself, short-circuiting this
// middleware and its CORP override.
//
// helmet()'s default Cross-Origin-Resource-Policy: same-origin blocks the
// frontend (a different origin) from loading these images even with CORS
// headers present, since CORP is enforced independently of CORS for plain
// <img> loads. Relax it just for this route; access is already restricted
// by corsOptions/CORS_ORIGIN above.
app.use(
    '/covers',
    cors(corsOptions),
    helmet.crossOriginResourcePolicy({ policy: 'cross-origin' }),
    express.static(path.join(publicPath, 'covers'))
);
app.use(express.static(publicPath));

// General throttle for the API: the search/similarity endpoints are
// unauthenticated and call out to Ollama (and, at creation time, Google
// Books), so an unlimited client can burn compute/API quota for free.
const apiLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 300,
    standardHeaders: true,
    legacyHeaders: false,
});
app.use('/api', apiLimiter);
app.use('/app', apiLimiter);

app.use('/api-docs', swaggerUi.serve, swaggerUi.setup(swaggerDocs));

// Authentication Middleware
const authenticateToken = (req: any, res: any, next: any) => {
    const authHeader = req.headers['authorization']
    const token = authHeader && authHeader.split(' ')[1];

    if (!token) return res.status(401).json({ error: 'Missing token' })

    jwt.verify(token, JWT_SECRET, (err: any, user: any) => {
        if (err) return res.status(403).json({ error: 'Invalid or expired token' });
        req.user = user;
        next();
    });
};

// POST /api/books only: also accepts the create-only ingest token used by the
// MCP server. Every other protected route keeps requiring an admin JWT.
const authenticateBookCreation = (req: any, res: any, next: any) => {
    const token = req.headers['authorization']?.split(' ')[1];
    if (token && isIngestToken(token, process.env.BOOK_INGEST_TOKEN_HASH)) {
        req.isIngest = true;
        return next();
    }
    return authenticateToken(req, res, next);
};

// One shared budget for the ingest token, whatever IP it is used from: it
// caps the damage if the token leaks.
const ingestLimiter = rateLimit({
    windowMs: 60 * 60 * 1000,
    limit: 20,
    standardHeaders: true,
    legacyHeaders: false,
    skip: (req: any) => !req.isIngest,
    skipFailedRequests: true,
    keyGenerator: () => 'ingest',
    message: { error: 'Hourly limit of new books reached, please try again later' },
});

const parseLimit = (value: unknown, fallback = 6, max = 20) => {
    const parsed = parseInt(String(value || ''), 10);
    if (Number.isNaN(parsed)) return fallback;
    return Math.min(Math.max(parsed, 1), max);
};


/**
 * @swagger
 * /api/books:
 *   get:
 *     summary: Retrieve a list of books
 *     description: Retrieve a list of books with optional search by title or author.
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: query
 *         name: search
 *         schema:
 *           type: string
 *         description: Search by title
 *       - in: query
 *         name: author
 *         schema:
 *           type: string
 *         description: Search by author
 *     responses:
 *       200:
 *         description: A list of books
 *         content:
 *           application/json:
 *             schema:
 *               type: array
 *               items:
 *                 $ref: '#/components/schemas/Book'
 */
// Main route: get all books (with optional search)
app.get('/api/books', authenticateToken, async (req, res) => {
    try {
        const { search, author } = req.query;

        let books;

        if (search) {
            // Global search using FTS
            const authorQuery = author ? String(author) : '';
            books = await prisma.$queryRaw`
                SELECT *, 
                       ts_rank(to_tsvector('simple', "title" || ' ' || "author"), websearch_to_tsquery('simple', ${search})) as rank
                FROM "Book"
                WHERE to_tsvector('simple', "title" || ' ' || "author") @@ websearch_to_tsquery('simple', ${search})
                  AND (
                    ${authorQuery} = '' 
                    OR to_tsvector('simple', "author") @@ websearch_to_tsquery('simple', ${authorQuery})
                    OR "author" % ${authorQuery}
                  )
                ORDER BY rank DESC
                LIMIT 50;
            `;
        } else if (author) {
            // Specific author search using FTS (order) + Trigrams (fuzzy/typos)
            const authorQuery = String(author);
            books = await prisma.$queryRaw`
                SELECT *, 
                       similarity("author", ${authorQuery}) as author_sim
                FROM "Book"
                WHERE to_tsvector('simple', "author") @@ websearch_to_tsquery('simple', ${authorQuery})
                   OR "author" % ${authorQuery}
                ORDER BY author_sim DESC
                LIMIT 50;
            `;
        } else {
            // Fallback: list all
            books = await prisma.book.findMany({
                orderBy: { title: 'asc' },
                take: 50
            });
        }

        res.json(books);
    } catch (error) {
        console.error(error);
        res.status(500).json({ error: 'Error getting the list of books' });
    }
});

/**
 * @swagger
 * /app/books/{id}:
 *   get:
 *     summary: Get a book by ID
 *     description: Retrieve details of a specific book.
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: integer
 *         description: Numeric ID of the book to retrieve
 *     responses:
 *       200:
 *         description: A single book
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Book'
 *       404:
 *         description: Book not found
 */
// Route for single book
app.get('/app/books/:id', async (req, res) => {
    const { id } = req.params;
    try {
        const book = await prisma.book.findUnique({
            where: { id: Number(id) }
        });
        if (book) res.json(book);
        else res.status(404).json({ error: 'Libro non trovato' });
    } catch (error) {
        res.status(500).json({ error: 'Error getting book from database' });
    }
});

/**
 * @swagger
 * /app/books/{id}/similar:
 *   get:
 *     summary: Get books similar to a specific book
 *     description: Finds nearest neighbours using pgvector cosine distance against the book's Gemma embedding.
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: integer
 *         description: Numeric ID of the source book
 *       - in: query
 *         name: limit
 *         schema:
 *           type: integer
 *           default: 6
 *         description: Maximum number of similar books to return
 *     responses:
 *       200:
 *         description: Ordered list of similar books
 *         content:
 *           application/json:
 *             schema:
 *               type: array
 *               items:
 *                 $ref: '#/components/schemas/SimilarBook'
 *       400:
 *         description: Invalid book ID
 *       404:
 *         description: Book not found
 *       422:
 *         description: Book has no embedding for similarity search
 */
app.get('/app/books/:id/similar', async (req, res) => {
    const bookId = Number(req.params.id);

    if (!Number.isInteger(bookId) || bookId <= 0) {
        return res.status(400).json({ error: 'Invalid book ID' });
    }

    try {
        const [sourceBook] = await prisma.$queryRaw<{
            id: number;
            hasEmbedding: boolean;
        }[]>`
            SELECT "id",
                   "embeddingGemma" IS NOT NULL AS "hasEmbedding"
            FROM "Book"
            WHERE "id" = ${bookId}
            LIMIT 1;
        `;

        if (!sourceBook) {
            return res.status(404).json({ error: 'Libro non trovato' });
        }

        if (!sourceBook.hasEmbedding) {
            return res.status(422).json({ error: 'No embedding available for this book' });
        }

        const maxResults = parseLimit(req.query.limit);
        const similarBooks = await prisma.$queryRaw`
            SELECT b."id",
                   b."title",
                   b."author",
                   b."description",
                   b."coverUrl",
                   b."language",
                   b."publishingHouse",
                   b."format",
                   b."publishedDate",
                   b."firstPublishedYear",
                   1 - (b."embeddingGemma" <=> src."embeddingGemma") AS "similarity"
            FROM "Book" b, (SELECT "embeddingGemma" FROM "Book" WHERE "id" = ${bookId}) AS src
            WHERE b."id" <> ${bookId}
              AND b."embeddingGemma" IS NOT NULL
            ORDER BY b."embeddingGemma" <=> src."embeddingGemma" ASC
            LIMIT ${maxResults};
        `;

        res.json(similarBooks);
    } catch (error) {
        console.error('Error getting similar books:', error);
        res.status(500).json({ error: 'Error getting similar books' });
    }
});

/**
 * @swagger
 * /api/books:
 *   post:
 *     summary: Create a new book
 *     description: Creates a new book and automatically generates a Gemma embedding for it. Also accepts the create-only ingest token, which requires an author, may not set coverUrl, and is refused duplicates.
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - title
 *             properties:
 *               title:
 *                 type: string
 *               author:
 *                 type: string
 *               description:
 *                 type: string
 *               coverUrl:
 *                 type: string
 *               publishingHouse:
 *                 type: string
 *               language:
 *                 type: string
 *               format:
 *                 type: string
 *                 enum: [Ebook, Cartaceo]
 *               publishedDate:
 *                 type: string
 *                 example: '2011-01-10'
 *                 description: Date of this edition, as YYYY, YYYY-MM or YYYY-MM-DD.
 *               isbn:
 *                 type: string
 *                 description: Not stored. With the ingest token, used to look for the cover on Open Library.
 *     responses:
 *       201:
 *         description: Created. The returned object is the initial record; cover, description and firstPublishedYear are saved right after, so fetch the book again to see them.
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Book'
 *       400:
 *         description: Invalid or missing field
 *       401:
 *          description: Unauthorized
 *       409:
 *         description: Ingest token only. Same title, author and format already in the catalog; existingId is its ID.
 *       429:
 *         description: Hourly limit for the ingest token reached
 */
// Authenticated route to add books
app.post('/api/books', authenticateBookCreation, ingestLimiter, async (req: any, res) => {
    let input: NewBookInput;
    try {
        input = parseNewBook(req.body, Boolean(req.isIngest));
    } catch (err) {
        if (err instanceof InvalidBookError) return res.status(400).json({ error: err.message });
        throw err;
    }
    const { title, author, description, coverUrl } = input;

    try {
        if (req.isIngest) {
            const key = duplicateKey(input);
            const books = await prisma.book.findMany({
                select: { id: true, title: true, author: true, format: true }
            });
            const existing = books.find(book => duplicateKey(book) === key);
            if (existing) {
                return res.status(409).json({ error: 'Book already in the catalog', existingId: existing.id });
            }
        }

        const newBook = await prisma.book.create({
            data: {
                title,
                author,
                description: description ?? null,
                coverUrl: coverUrl ?? null,
                publishingHouse: input.publishingHouse || null,
                language: input.language || null,
                publishedDate: input.publishedDate || null,
                format: input.format
            }
        });
        console.log(`✅ Book saved: ${title}`)
        let finalCoverUrl = coverUrl;
        let finalDescription = description;

        // 1. Cover and missing metadata
        if (req.isIngest) {
            // Metadata comes from the client. The cover is looked up by ISBN,
            // so it belongs to this edition; without a match there is none.
            if (input.isbn) {
                try {
                    finalCoverUrl = await downloadCover(openLibraryCoverUrl(input.isbn), newBook.id);
                } catch {
                    console.warn(`No Open Library cover for: ${title}`);
                }
            }
        } else try {
            const queryTitle = (title.split('(')[0] ?? title).trim();
            const googleBooksRes = await axios.get(`https://www.googleapis.com/books/v1/volumes`, {
                params: {
                    q: `intitle:${queryTitle}+inauthor:${author}`,
                    maxResults: 1
                }
            });

            const item = googleBooksRes.data.items?.[0];
            const data = item?.volumeInfo;
            const volumeId = item?.id;

            if (data && volumeId) {
                const remoteCoverUrl = `https://books.google.com/books/publisher/content/images/frontcover/${volumeId}?fife=w400-h600&source=gbs_api`;
                // Cache cover locally
                try {
                    finalCoverUrl = await downloadCover(remoteCoverUrl, newBook.id);
                } catch (dlError) {
                    console.error(`Error downloading cover for: ${title}`, dlError);
                }

                if (!description && data.description) {
                    finalDescription = data.description;
                }
            }
        } catch (gbError) {
            console.error(`Error fetching Google Books metadata for: ${title}`, gbError);
        }

        // 2. Generate Embedding & Update DB
        try {
            const textToEmbed = `${title} ${finalDescription || ''}`;
            const embeddingGemma = await EmbeddingService.generateGemmaEmbedding(textToEmbed);

            // Update database with metadata (cover, description) and the embedding vector
            await prisma.$executeRaw`
                UPDATE "Book"
                SET "embeddingGemma" = ${`[${embeddingGemma.join(',')}]`}::vector,
                    "coverUrl" = ${finalCoverUrl || null},
                    "description" = ${finalDescription || null}
                WHERE "id" = ${newBook.id}
            `;
            console.log(`Embedding (Gemma) and local cover generated for: ${title}`);
        } catch (embError) {
            console.error(`Error generating embeddings for: ${title}`, embError);

            // If embedding fails but metadata was successfully fetched, still save the metadata
            if (finalCoverUrl !== coverUrl || finalDescription !== description) {
                try {
                    await prisma.book.update({
                        where: { id: newBook.id },
                        data: {
                            coverUrl: finalCoverUrl ?? null,
                            description: finalDescription ?? null
                        }
                    });
                } catch (dbError) {
                    console.error(`Error updating book metadata after embedding failure for: ${title}`, dbError);
                }
            }
        }

        // 3. First edition year (Open Library + Wikidata). Best effort: a
        // failure leaves firstPublishedSource NULL so the enrichment script
        // retries it later.
        try {
            const firstEdition = author ? await findFirstEditionYear({ title, author, language: newBook.language }) : null;
            await prisma.book.update({
                where: { id: newBook.id },
                data: {
                    firstPublishedYear: firstEdition?.year ?? null,
                    firstPublishedSource: firstEdition?.source ?? 'not_found',
                },
            });
            if (firstEdition) console.log(`📅 First edition of ${title}: ${firstEdition.year} (${firstEdition.source})`);
        } catch (feError) {
            console.error(`Error looking up first edition for: ${title}`, feError);
        }
        res.status(201).json(newBook);
    } catch (error) {
        console.error(`Error saving:`, error);
        res.status(500).json({ error: "Error during database saving" });
    }
});

/**
 * @swagger
 * /api/books/{id}:
 *   patch:
 *     summary: Update an existing book
 *     description: Updates a book's details. If the title or description is changed, its Gemma embedding is automatically regenerated.
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: integer
 *         description: Numeric ID of the book to update
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               title:
 *                 type: string
 *               author:
 *                 type: string
 *               description:
 *                 type: string
 *               coverUrl:
 *                 type: string
 *               publishingHouse:
 *                 type: string
 *               language:
 *                 type: string
 *               format:
 *                 type: string
 *               publishedDate:
 *                 type: string
 *               firstPublishedYear:
 *                 type: integer
 *                 nullable: true
 *                 description: Year the work was first published. Setting it marks the value as manually curated.
 *     responses:
 *       200:
 *         description: Updated book object
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Book'
 *       400:
 *         description: Invalid firstPublishedYear, or cover image could not be fetched
 *       404:
 *         description: Book not found
 *       401:
 *         description: Unauthorized
 */
// Fields a client is allowed to update. Anything else in the body (id,
// createdAt, embedding, embeddingGemma, ...) is silently dropped instead of
// being passed straight through to Prisma.
const UPDATABLE_BOOK_FIELDS = [
    'title', 'author', 'description', 'coverUrl',
    'publishingHouse', 'language', 'format', 'publishedDate',
] as const;

type UpdatableBookFields = Partial<Record<typeof UPDATABLE_BOOK_FIELDS[number], string>> & {
    firstPublishedYear?: number | null;
    firstPublishedSource?: string | null;
};

function pickUpdatableFields(body: Record<string, unknown>): UpdatableBookFields {
    const result: UpdatableBookFields = {};
    for (const field of UPDATABLE_BOOK_FIELDS) {
        if (body[field] !== undefined) result[field] = String(body[field]);
    }
    // Numeric field: null clears it (and its source, so the enrichment
    // script picks the book up again); otherwise it must be an integer year.
    if (body.firstPublishedYear !== undefined) {
        if (body.firstPublishedYear === null || body.firstPublishedYear === '') {
            result.firstPublishedYear = null;
            result.firstPublishedSource = null;
        } else {
            const year = Number(body.firstPublishedYear);
            if (!Number.isInteger(year) || year > new Date().getFullYear()) {
                throw new InvalidFieldError('firstPublishedYear must be an integer year not in the future');
            }
            result.firstPublishedYear = year;
            result.firstPublishedSource = 'manual';
        }
    }
    return result;
}

class InvalidFieldError extends Error {}

app.patch('/api/books/:id', authenticateToken, async (req, res) => {
    const { id } = req.params;
    let updateData: UpdatableBookFields;
    try {
        updateData = pickUpdatableFields(req.body || {});
    } catch (err) {
        if (err instanceof InvalidFieldError) return res.status(400).json({ error: err.message });
        throw err;
    }
    try {
        // If coverUrl is provided and it's a remote URL, cache it locally
        if (updateData.coverUrl && updateData.coverUrl.startsWith('http')) {
            console.log(`📥 Starting cover download for book ${id} from: ${updateData.coverUrl}`);
            try {
                updateData.coverUrl = await downloadCover(updateData.coverUrl, Number(id));
                console.log(`✅ Download finished for book ${id}. New path: ${updateData.coverUrl}`);
            } catch (dlError: any) {
                return res.status(400).json({ error: `Could not fetch cover image: ${dlError.message || 'download failed'}` });
            }
        }

        const updatedBook = await prisma.book.update({
            where: { id: Number(id) },
            data: updateData
        });

        // Trigger embedding update if title or description changed
        if (updateData.title !== undefined || updateData.description !== undefined) {
            try {
                const textToEmbed = `${updatedBook.title} ${updatedBook.description || ''}`;
                const embeddingGemma = await EmbeddingService.generateGemmaEmbedding(textToEmbed);

                await prisma.$executeRaw`
                    UPDATE "Book"
                    SET "embeddingGemma" = ${`[${embeddingGemma.join(',')}]`}::vector
                    WHERE "id" = ${updatedBook.id}
                `;
                console.log(`✅ Embeddings updated for: ${updatedBook.title}`);
            } catch (embError) {
                console.error(`❌ Error updating embedding for: ${updatedBook.title}`, embError);
            }
        }

        res.json(updatedBook);

    } catch (error: any) {
        if (error.code === 'P2025') {
            return res.status(404).json({ error: 'Book not found' });
        }
        res.status(500).json({ error: 'Error during update' });
    }
});

// New public route to get all catalogue with pagination
// GET /app/books?page=1&limit=10
// GET /app/books?search=Harry

/**
 * @swagger
 * /api/catalog:
 *   get:
 *     summary: Public catalog with pagination
 *     parameters:
 *       - in: query
 *         name: page
 *         schema: { type: integer, default: 1 }
 *       - in: query
 *         name: limit
 *         schema: { type: integer, default: 20 }
 *       - in: query
 *         name: search
 *         schema: { type: string }
 *     responses:
 *       200:
 *         description: List of books with pagination info
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 data:
 *                   type: array
 *                   items:
 *                     $ref: '#/components/schemas/Book'
 *                 pagination:
 *                   type: object
 *                   properties:
 *                     total: { type: integer }
 *                     page: { type: integer }
 *                     limit: { type: integer }
 *                     totalPages: { type: integer }
 */
app.get('/api/catalog', async (req, res) => {
    try {
        // Reading params with default values
        const page = parseInt(req.query.page as string) || 1;
        const limit = parseInt(req.query.limit as string) || 20;
        const search = req.query.search as string;

        // calculate how many elements to skip
        const skip = (page - 1) * limit;

        // build search filter
        // search word in title or author
        const whereCondition = search ? {
            OR: [
                { title: { contains: search, mode: 'insensitive' as const } },
                { author: { contains: search, mode: 'insensitive' as const } }
            ]
        } : {};

        // execute query with pagination
        let books;
        let total;

        if (search) {
            [books, total] = await Promise.all([
                prisma.$queryRaw`
                    SELECT * FROM "Book"
                    WHERE to_tsvector('simple', "title" || ' ' || "author") @@ websearch_to_tsquery('simple', ${search})
                    ORDER BY ts_rank(to_tsvector('simple', "title" || ' ' || "author"), websearch_to_tsquery('simple', ${search})) DESC
                    LIMIT ${limit} OFFSET ${skip};
                `,
                prisma.$queryRaw<{ count: bigint }[]>`
                    SELECT COUNT(*) as count FROM "Book"
                    WHERE to_tsvector('simple', "title" || ' ' || "author") @@ websearch_to_tsquery('simple', ${search})
                `.then(res => Number(res[0]?.count || 0))
            ]);
        } else {
            [books, total] = await Promise.all([
                prisma.book.findMany({
                    where: whereCondition,
                    skip: skip,
                    take: limit,
                    orderBy: { title: 'asc' }
                }),
                prisma.book.count({ where: whereCondition })
            ]);
        }

        // return data + pagination metadata
        res.json({
            data: books,
            pagination: {
                total,
                page,
                limit,
                totalPages: Math.ceil(total / limit)
            }
        });
    } catch (error) {
        console.error(error);
        res.status(500).json({ error: 'Error retrieving books' });
    }

});

/**
 * @swagger
 * /api/search/similar:
 *   get:
 *     summary: Search books by semantic similarity
 *     description: Converts the query into a Gemma embedding and finds the most similar books using vector distance.
 *     parameters:
 *       - in: query
 *         name: query
 *         required: true
 *         schema:
 *           type: string
 *         description: The search phrase (e.g., "books about space travel")
 *       - in: query
 *         name: limit
 *         schema:
 *           type: integer
 *           default: 5
 *     responses:
 *       200:
 *         description: List of similar books
 *       400:
 *         description: Missing query
 */
app.get('/api/search/similar', async (req, res) => {
    try {
        const { query, limit } = req.query;

        console.log(`🔎 Semantic search for: "${query}"`);

        if (!query) {
            return res.status(400).json({ error: "Query parameter is required" });
        }

        const maxResults = parseInt(limit as string) || 5;
        const embedding = await EmbeddingService.generateGemmaEmbedding(String(query));
        const embeddingString = `[${embedding.join(',')}]`;

        // Perform vector search using cosine distance (<=>)
        const books = await prisma.$queryRaw`
            SELECT "id", "title", "author", "description", "coverUrl",
                   1 - ("embeddingGemma" <=> ${embeddingString}::vector) as similarity
            FROM "Book"
            WHERE "embeddingGemma" IS NOT NULL
            ORDER BY "embeddingGemma" <=> ${embeddingString}::vector ASC
            LIMIT ${maxResults};
        `;

        res.json(books);

    } catch (error) {
        console.error("Error in semantic search:", error);
        res.status(500).json({ error: "Internal server error during search" });
    }
});

/**
 * @swagger
 * /api/login:
 *   post:
 *     summary: Login to get a JWT token
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - password
 *             properties:
 *               password:
 *                 type: string
 *     responses:
 *       200:
 *         description: Successful login
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 token:
 *                   type: string
 *       401:
 *         description: Wrong password
 */
console.log("Configuring route /api/login...");

// Throttle login attempts: 10 tries per IP every 15 minutes, on top of the
// constant-time comparison below, to make brute-forcing ADMIN_PASSWORD
// impractical.
const loginLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 10,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Too many login attempts, please try again later' },
});

// Constant-time comparison so response timing doesn't leak how many
// characters of the password were correct.
function safeCompare(a: string, b: string): boolean {
    const bufA = crypto.createHash('sha256').update(a).digest();
    const bufB = crypto.createHash('sha256').update(b).digest();
    return crypto.timingSafeEqual(bufA, bufB);
}

app.post('/api/login', loginLimiter, (req, res) => {
    const { password } = req.body;
    const adminPassword = process.env.ADMIN_PASSWORD;

    if (adminPassword && typeof password === 'string' && safeCompare(password, adminPassword)) {
        // Generate token is password is ok
        const token = jwt.sign(
            {
                sub: 'admin',
                iss: 'trnq'
            },
            JWT_SECRET,
            { expiresIn: '24h' } // the token expires every day
        );
        return res.json({ token });
    }

    res.status(401).json({ error: "Wrong password" });
});

app.listen(port, () => {
    console.log(`Server listing on http://localhost:${port}`);
});
