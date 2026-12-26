# 📚 Book Catalog API

A robust, containerized Node.js backend for managing a personal book catalog, featuring automated data enrichment via the Google Books API and secure JWT-based authentication.

---

## 🚀 Features

-   **Comprehensive Book Management**: Create, list, search, and detail views for your library.
-   **Smart Enrichment**: Automatically fetches descriptions, cover images, and publication details using the **Google Books API**.
-   **Bulk Import**: Quickly seed your database from existing text-based lists.
-   **Secure by Design**: Protected endpoints using **JWT (JSON Web Tokens)**.
-   **Interactive API Docs**: Built-in **Swagger UI** for testing and exploration.
-   **Containerized Environment**: Easy deployment and development using **Docker** and **Docker Compose**.
-   **Type-Safe Architecture**: Built with **TypeScript** and **Prisma ORM** for maximum reliability.

---

## 🛠 Technology Stack

-   **Language**: [TypeScript](https://www.typescriptlang.org/)
-   **Framework**: [Express.js](https://expressjs.com/)
-   **Database**: [PostgreSQL](https://www.postgresql.org/)
-   **ORM**: [Prisma](https://www.prisma.io/)
-   **Documentation**: [Swagger / OpenAPI 3.0](https://swagger.io/)
-   **Containerization**: [Docker](https://www.docker.com/)

---

## 📂 Project Structure

```bash
.
├── .github/workflows/    # CI/CD - Automated SSH deployment
├── backend/
│   ├── data/             # Seeding source files
│   ├── prisma/           # Database schema & migrations
│   ├── server.ts         # Main entry point & API routes
│   ├── importEbooks.ts   # Bulk import utility
│   └── enrichBooks.ts    # Google Books enrichment script
├── docker-compose.yml    # Orchestrates PG and Adminer
└── README.md
```

---

## 🚦 Getting Started

### 1. Prerequisites
- Docker & Docker Compose
- Node.js (v20+ recommended)

### 2. Environment Setup
Create a `.env` file in the root directory (and ensure `backend/.env` is also present if running locally without Docker):

```env
DATABASE_URL="postgresql://user:password@localhost:5432/book_catalog"
JWT_SECRET="your_very_secret_key"
ADMIN_PASSWORD="your_admin_access_password"
# Optional: SHA-256 of the create-only token used by the MCP server (see
# mcp/README.md). Unset, that token is disabled.
BOOK_INGEST_TOKEN_HASH=""
# Needed for covers and descriptions: Google Books rejects keyless requests.
GOOGLE_BOOKS_API_KEY=""
PORT=3000
# Comma-separated list of origins allowed to call the API (e.g. your
# frontend's URL). Left unset, the server allows any origin and logs a
# warning on startup — fine for local dev, not for a public deployment.
CORS_ORIGIN="https://your-frontend.example.com"
```

### 3. Installation & Database Setup
```bash
# Start infrastructure
docker-compose up -d

# Install dependencies (in /backend)
cd backend
npm install

# Initialize database
npx prisma migrate dev
```

---

## 📖 Usage

### Running Locally
- **Development**: `npm run dev` (with hot-reloading via `tsx`)
- **Productionize**: `npm start`

### Seeding Data
1. Place a text file in `backend/data/catalogo-ebook.txt`.
2. Run the import script: `npx tsx importEbooks.ts`
3. Enrich the data: `npx tsx enrichBooks.ts`
4. Add first-edition years: `npm run enrich:first-edition` (see below)

### First edition year
`publishedDate` is the date of the specific edition in the catalog (usually the e-book). `firstPublishedYear` is the year the **work** was first published, looked up from [Open Library](https://openlibrary.org/developers/api) and [Wikidata](https://www.wikidata.org/) (no API keys needed); the oldest plausible year wins. Wikidata is what catches translated classics (e.g. *Sonata a Kreutzer* → 1889), which Open Library often files as separate works.

`firstPublishedSource` records the origin: `openlibrary`, `wikidata`, `googlebooks` (edition date was older than any match), `manual` (set via `PATCH /api/books/:id`), or `not_found`. `NULL` means not looked up yet.

```bash
cd backend
npm run enrich:first-edition -- --dry-run --limit 20   # preview, writes nothing
npm run enrich:first-edition                           # all pending books (resumable)
npm run enrich:first-edition -- --retry-not-found      # retry previous misses
```

New books created via `POST /api/books` get the year automatically. To fix a wrong value: `PATCH /api/books/:id` with `{"firstPublishedYear": 1819}` (or `null` to clear it and let the script retry).

---

## 🔌 API Documentation

Once the server is running, access the interactive documentation at:
👉 **[http://localhost:3000/api-docs](http://localhost:3000/api-docs)**

### Key Endpoints
| Method | Endpoint | Description | Auth |
| :--- | :--- | :--- | :--- |
| `POST` | `/api/login` | Exchange password for JWT | No |
| `GET` | `/api/books` | List books (supports `search`, `author`) | Yes |
| `GET` | `/app/books/:id`| Get book details | No |
| `GET` | `/app/books/:id/similar`| Get similar books ordered by vector similarity | No |
| `POST` | `/api/books` | Manual book entry | Yes |
| `PATCH` | `/api/books/:id` | Update a book (incl. `firstPublishedYear`) | Yes |
| `GET` | `/api/catalog` | Public paginated catalog | No |

---

## 🚢 Deployment

This project includes a **GitHub Actions** workflow for automated deployment.
- **Triggers**: On push to `main` branch.
- **Process**: Code checkout → SSH to server → `git pull` → `docker compose up --build`.

**Required GitHub Secrets:**
- `SERVER_IP`, `SERVER_USER`, `SSH_PRIVATE_KEY`

---

## 🗺 Roadmap

Current development focus:
- [ ] **Semantic Search**: Implementing vector embeddings for better discovery (multilingual).
- [ ] **Vector Database Integration**: Migration to a vector-capable store.
- [ ] Create new **multilingual embeddings** with [EmbeddingGemma](https://ai.google.dev/gemma/docs/embeddinggemma)
