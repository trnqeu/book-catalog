import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'crypto';
import axios, { AxiosError } from 'axios';
import { duplicateKey, InvalidBookError, isIngestToken, parseNewBook } from '../src/lib/bookIngest';
import { describeGoogleError, getVolume } from '../src/lib/googleBooks';

const hash = crypto.createHash('sha256').update('secret').digest('hex');
const book = { title: ' Dune ', author: 'Frank Herbert' };

test('ingest token: only the matching one, and only when configured', () => {
    assert.equal(isIngestToken('secret', hash), true);
    assert.equal(isIngestToken('wrong', hash), false);
    assert.equal(isIngestToken(hash, hash), false);
    for (const unset of [undefined, '', 'secret', 'zz']) {
        assert.equal(isIngestToken('secret', unset), false);
        assert.equal(isIngestToken('', unset), false);
    }
});

test('valid input is trimmed, defaulted and stripped of unknown fields', () => {
    assert.deepEqual(parseNewBook({ ...book, id: 1, embedding: 'x' }, true),
        { title: 'Dune', author: 'Frank Herbert', format: 'Ebook' });
});

test('admin panel payload is still accepted', () => {
    const payload = { title: 'Dune', author: '', description: 'd', coverUrl: '', publishingHouse: '', language: 'it', format: 'Cartaceo' };
    assert.deepEqual(parseNewBook(payload, false), payload);
});

test('invalid input is rejected', () => {
    const bad: [unknown, boolean][] = [
        [undefined, false], [[], false], [{}, false], [{ title: '  ' }, false],
        [{ title: { a: 1 } }, false], [{ title: 'x'.repeat(501) }, false],
        [{ ...book, format: 'PDF' }, false], [{ ...book, format: ['Ebook'] }, false],
        [{ ...book, googleBooksId: '../../secrets' }, false],
        [{ title: 'Dune' }, true],
        [{ ...book, coverUrl: 'https://example.com/a.jpg' }, true],
        [{ ...book, description: 'text' }, true],
    ];
    for (const [body, ingest] of bad) {
        assert.throws(() => parseNewBook(body, ingest), InvalidBookError, JSON.stringify(body));
    }
});

test('duplicates: same work and format, whatever the spelling', () => {
    const key = (title: string, author = 'Lev Tolstoj', format = 'Ebook') => duplicateKey({ title, author, format });
    assert.equal(key('Perché?  Sì (Italian Edition)'), key('perche si', 'Tolstoj, Lev'));
    assert.notEqual(key('Dune'), key('Dune', 'Lev Tolstoj', 'Cartaceo'));
    assert.notEqual(key('Dune (Vol. 1)'), key('Dune (Vol. 2)'));
    assert.notEqual(key('Преступление'), key('Идиот'));
});

test('getVolume: plain-text description, null on 404, key never in error text', async () => {
    const get = mock.method(axios, 'get', async () => ({
        data: { id: 'abcdefghijkl', volumeInfo: { description: '<p>Uno &amp; <b>due</b></p>' } },
    }));
    assert.equal((await getVolume('abcdefghijkl'))?.volumeInfo.description, 'Uno & due');
    const fail = (status: number) => new AxiosError('x?key=SECRET', 'E', undefined, undefined, { status } as any);
    get.mock.mockImplementation(async () => { throw fail(404); });
    assert.equal(await getVolume('abcdefghijkl'), null);
    get.mock.mockImplementation(async () => { throw fail(429); });
    await assert.rejects(getVolume('abcdefghijkl'));
    assert.equal(describeGoogleError(fail(429)), 'HTTP 429');
    get.mock.restore();
});
