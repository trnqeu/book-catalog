import axios from 'axios';

const VOLUMES_URL = 'https://www.googleapis.com/books/v1/volumes';
const TIMEOUT_MS = 10_000;

export interface GoogleVolume {
    id: string;
    volumeInfo: {
        description?: string;
        publisher?: string;
        publishedDate?: string;
        language?: string;
    };
}

// Google no longer grants any quota to requests without an API key.
function keyParam(): { key?: string } {
    const key = process.env.GOOGLE_BOOKS_API_KEY;
    return key ? { key } : {};
}

/**
 * Short reason for a failed call. Never log or return the axios error
 * itself: its config contains the API key.
 */
export function describeGoogleError(error: unknown): string {
    if (axios.isAxiosError(error)) {
        return error.response ? `HTTP ${error.response.status}` : (error.code ?? 'network error');
    }
    return 'unexpected error';
}

/** One exact edition, or null when Google Books doesn't know the ID. */
export async function getVolume(volumeId: string): Promise<GoogleVolume | null> {
    try {
        const { data } = await axios.get(`${VOLUMES_URL}/${encodeURIComponent(volumeId)}`, {
            params: keyParam(),
            timeout: TIMEOUT_MS,
        });
        if (!data?.id || !data.volumeInfo) return null;
        // Unlike search results, single volumes have HTML descriptions.
        const description = data.volumeInfo.description;
        return {
            id: data.id,
            volumeInfo: {
                ...data.volumeInfo,
                ...(description ? { description: htmlToText(description) } : {}),
            },
        };
    } catch (error) {
        if (axios.isAxiosError(error) && error.response?.status === 404) return null;
        throw error;
    }
}

/** Best guess by title and author; may be a different edition. */
export async function searchVolume(title: string, author: string): Promise<GoogleVolume | null> {
    const queryTitle = (title.split('(')[0] ?? title).trim();
    const { data } = await axios.get(VOLUMES_URL, {
        params: { q: `intitle:${queryTitle}+inauthor:${author}`, maxResults: 1, ...keyParam() },
        timeout: TIMEOUT_MS,
    });
    const item = data.items?.[0];
    return item?.id && item.volumeInfo ? item : null;
}

export function htmlToText(html: string): string {
    return html
        .replace(/<br\s*\/?>|<\/p>/gi, '\n')
        .replace(/<[^>]*>/g, '')
        .replace(/&nbsp;/g, ' ')
        .replace(/&quot;/g, '"')
        .replace(/&#39;/g, "'")
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&amp;/g, '&')
        .replace(/\n{3,}/g, '\n\n')
        .trim();
}
