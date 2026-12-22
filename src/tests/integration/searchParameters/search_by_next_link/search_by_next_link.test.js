// test file
const person1Resource = require('./fixtures/Person/person1.json');
const person2Resource = require('./fixtures/Person/person2.json');

// expected
const expectedPerson1Resource = require('./fixtures/expected/expected_person1.json');
const expectedPerson2Resource = require('./fixtures/expected/expected_person2.json');

const {
    commonBeforeEach,
    commonAfterEach,
    getHeaders,
    createTestRequest
} = require('../../common');
const { describe, beforeEach, afterEach, test, expect } = require('@jest/globals');

describe('Next link Tests', () => {
    beforeEach(async () => {
        await commonBeforeEach();
    });

    afterEach(async () => {
        await commonAfterEach();
    });

    describe('Person search Tests', () => {
        test('next link is present and works', async () => {
            // change DEFAULT_SORT_ID to _uuid
            const defaultSortId = process.env.DEFAULT_SORT_ID;
            process.env.DEFAULT_SORT_ID = '_uuid';

            const request = await createTestRequest();

            // add the resources to FHIR server
            let resp = await request
                .post('/4_0_0/Person/1/$merge')
                .send(person1Resource)
                .set(getHeaders());

            // noinspection JSUnresolvedFunction
            expect(resp).toHaveMergeResponse({ created: true });

            resp = await request
                .post('/4_0_0/Person/2/$merge')
                .send(person2Resource)
                .set(getHeaders());

            // noinspection JSUnresolvedFunction
            expect(resp).toHaveMergeResponse({ created: true });

            // response should have person2 as the only resource and nextLink should be present
            resp = await request
                .get('/4_0_0/Person?_count=1&_bundle=1')
                .set(getHeaders());

            expect(resp.body.entry).toBeDefined();
            expect(resp.body.entry.length).toEqual(1);
            const person2 = resp.body.entry[0].resource;
            delete person2.meta.lastUpdated;
            expect(person2).toEqual(expectedPerson2Resource);

            expect(resp.body.link).toBeDefined();
            expect(resp.body.link.length).toEqual(2);

            let nextLink = resp.body.link.find(link => link.relation === 'next').url;
            nextLink = nextLink.replace('http://localhost:3000', '');
            expect(nextLink).toEqual('/4_0_0/Person?_count=1&_bundle=1&id%3Aabove=941f082a-39a9-5f55-9630-5839a010e1bc');

            // response should have person1 as the only resource and nextLink should be present
            resp = await request
                .get(nextLink)
                .set(getHeaders());

            expect(resp.body.entry).toBeDefined();
            expect(resp.body.entry.length).toEqual(1);
            const person1 = resp.body.entry[0].resource;
            delete person1.meta.lastUpdated;
            expect(person1).toEqual(expectedPerson1Resource);

            expect(resp.body.link).toBeDefined();
            expect(resp.body.link.length).toEqual(2);
            nextLink = resp.body.link.find(link => link.relation === 'next').url;
            nextLink = nextLink.replace('http://localhost:3000', '');
            expect(nextLink).toEqual('/4_0_0/Person?_count=1&_bundle=1&id%3Aabove=c87b8e53-b3db-53a0-aa92-05f4a3fb9d15');

            // response should not have any resource and nextLink should not be present
            resp = await request
                .get(nextLink)
                .set(getHeaders());

            expect(resp.body.entry).toBeDefined();
            expect(resp.body.entry.length).toEqual(0);

            expect(resp.body.link).toBeDefined();
            expect(resp.body.link.length).toEqual(1);

            // revert DEFAULT_SORT_ID to original value
            process.env.DEFAULT_SORT_ID = defaultSortId;
        });

        test('next link is present and works', async () => {
            // change DEFAULT_SORT_ID to _uuid
            const defaultSortId = process.env.DEFAULT_SORT_ID;
            process.env.DEFAULT_SORT_ID = '_uuid';

            const request = await createTestRequest();

            // add the resources to FHIR server
            let resp = await request
                .post('/4_0_0/Person/1/$merge')
                .send(person1Resource)
                .set(getHeaders());

            // noinspection JSUnresolvedFunction
            expect(resp).toHaveMergeResponse({ created: true });

            resp = await request
                .post('/4_0_0/Person/2/$merge')
                .send(person2Resource)
                .set(getHeaders());

            // noinspection JSUnresolvedFunction
            expect(resp).toHaveMergeResponse({ created: true });

            // response should have person2 as the only resource and nextLink should be present
            resp = await request
                .get('/4_0_0/Person?_count=1&_bundle=1&_elements=id')
                .set(getHeaders());

            expect(resp.body.entry).toBeDefined();
            expect(resp.body.entry.length).toEqual(1);
            const person2 = resp.body.entry[0].resource;
            expect(person2).toEqual({ id: '2', resourceType: 'Person' });

            expect(resp.body.link).toBeDefined();
            expect(resp.body.link.length).toEqual(2);

            let nextLink = resp.body.link.find(link => link.relation === 'next').url;
            nextLink = nextLink.replace('http://localhost:3000', '');
            expect(nextLink).toEqual('/4_0_0/Person?_count=1&_bundle=1&_elements=id&id%3Aabove=941f082a-39a9-5f55-9630-5839a010e1bc');

            // response should have person1 as the only resource and nextLink should be present
            resp = await request
                .get(nextLink)
                .set(getHeaders());

            expect(resp.body.entry).toBeDefined();
            expect(resp.body.entry.length).toEqual(1);
            const person1 = resp.body.entry[0].resource;
            expect(person1).toEqual({ id: '1', resourceType: 'Person' });

            expect(resp.body.link).toBeDefined();
            expect(resp.body.link.length).toEqual(2);
            nextLink = resp.body.link.find(link => link.relation === 'next').url;
            nextLink = nextLink.replace('http://localhost:3000', '');
            expect(nextLink).toEqual('/4_0_0/Person?_count=1&_bundle=1&_elements=id&id%3Aabove=c87b8e53-b3db-53a0-aa92-05f4a3fb9d15');

            // response should not have any resource and nextLink should not be present
            resp = await request
                .get(nextLink)
                .set(getHeaders());

            expect(resp.body.entry).toBeDefined();
            expect(resp.body.entry.length).toEqual(0);

            expect(resp.body.link).toBeDefined();
            expect(resp.body.link.length).toEqual(1);

            // revert DEFAULT_SORT_ID to original value
            process.env.DEFAULT_SORT_ID = defaultSortId;
        });
    });
    describe('short page Tests', () => {
        // OMIT_NEXT_ON_SHORT_PAGE unset (default): a short last page keeps its next link.
        // OMIT_NEXT_ON_SHORT_PAGE=1: a short last page has no next link.
        test.each([
            ['non-streaming', '', undefined, true],
            ['streaming', '&_streamResponse=1', undefined, true],
            ['non-streaming', '', '1', false],
            ['streaming', '&_streamResponse=1', '1', false]
        ])('%s, OMIT_NEXT_ON_SHORT_PAGE %s: short page next link present is %s, full page always has next',
            async (name, extra, omitNextEnv, expectNextOnShortPage) => {
                const defaultSortId = process.env.DEFAULT_SORT_ID;
                const originalOmitNext = process.env.OMIT_NEXT_ON_SHORT_PAGE;
                process.env.DEFAULT_SORT_ID = '_uuid';
                if (omitNextEnv === undefined) {
                    delete process.env.OMIT_NEXT_ON_SHORT_PAGE;
                } else {
                    process.env.OMIT_NEXT_ON_SHORT_PAGE = omitNextEnv;
                }
                try {
                    await assertNextOnShortAndFullPage(extra, expectNextOnShortPage);
                } finally {
                    if (defaultSortId === undefined) {
                        delete process.env.DEFAULT_SORT_ID;
                    } else {
                        process.env.DEFAULT_SORT_ID = defaultSortId;
                    }
                    if (originalOmitNext === undefined) {
                        delete process.env.OMIT_NEXT_ON_SHORT_PAGE;
                    } else {
                        process.env.OMIT_NEXT_ON_SHORT_PAGE = originalOmitNext;
                    }
                }
            });

        const assertNextOnShortAndFullPage = async (extra, expectNextOnShortPage) => {
            const request = await createTestRequest();
            let resp = await request.post('/4_0_0/Person/1/$merge').send(person1Resource).set(getHeaders());
            expect(resp).toHaveMergeResponse({ created: true });
            resp = await request.post('/4_0_0/Person/2/$merge').send(person2Resource).set(getHeaders());
            expect(resp).toHaveMergeResponse({ created: true });

            const hasNext = (r) => (r.body.link || []).some(link => link.relation === 'next');

            // 2 rows exist, _count=5: short page
            resp = await request.get(`/4_0_0/Person?_count=5&_bundle=1&_sort=-_lastUpdated${extra}`).set(getHeaders());
            expect(resp.body.entry.length).toEqual(2);
            expect(hasNext(resp)).toBe(expectNextOnShortPage);

            // full page still has next
            resp = await request.get(`/4_0_0/Person?_count=2&_bundle=1&_sort=-_lastUpdated${extra}`).set(getHeaders());
            expect(resp.body.entry.length).toEqual(2);
            expect(hasNext(resp)).toBe(true);
        };
    });
});
