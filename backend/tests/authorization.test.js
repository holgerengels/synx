/**
 * Tests for category-based access control on all API routes (not just /config/ui).
 */
process.env.JWT_SECRET = 'test_secret';
process.env.REFRESH_JWT_SECRET = 'test_refresh_secret';

const jwt = require('jsonwebtoken');
const express = require('express');
const request = require('supertest');

jest.mock('../src/config', () => ({
    settings: { devMode: true },
    categories: [
        { name: 'students', access: [{ group: 'Abteilungsleitung' }, { group: 'Netzwerkteam' }] },
        { name: 'teachers', access: [{ group: 'Netzwerkteam' }] }
    ],
    domains: [
        { name: 'asv', category: 'students' },
        { name: 'untis', category: 'students' },
        { name: 'asv-teacher', category: 'teachers' },
        { name: 'matrix-teacher', category: 'teachers' }
    ],
    diffs: [
        { name: 'asv-untis', category: 'students', source: 'ASV', target: 'Untis' },
        { name: 'asv-teacher--matrix-teacher', category: 'teachers', source: 'ASV-Teacher', target: 'Matrix-Teacher' }
    ],
    tasks: [
        { name: 'student-task', category: 'students' },
        { name: 'teacher-task', category: 'teachers' }
    ]
}));

const mockDomain = () => ({
    getIdentities: jest.fn().mockResolvedValue([{ userId: 'x' }]),
    invalidate: jest.fn(),
    hasActiveClients: jest.fn().mockResolvedValue({ active: false, count: 0 })
});
jest.mock('../src/domains/registry', () => ({ getDomain: jest.fn(), registerDomain: jest.fn() }));

const mockRunTask = jest.fn().mockResolvedValue({ success: true, details: {} });
jest.mock('../src/utils/taskRunner', () => ({ runTask: mockRunTask }));
jest.mock('../src/models/PendingRemoval', () => ({}));

const mockExecute = jest.fn().mockResolvedValue({ details: {} });
jest.mock('../src/tasks', () => ({
    'asv-untis-diff': { name: 'asv-untis-diff', execute: mockExecute },
    'asv-untis-sync': { name: 'asv-untis-sync', execute: mockExecute, format: () => '' },
    'undeclared-task': {}
}));

const mockFind = jest.fn(() => ({ sort: () => ({ skip: () => ({ limit: async () => [] }) }) }));
jest.mock('../src/models/Log', () => ({
    find: mockFind,
    countDocuments: jest.fn().mockResolvedValue(0),
    distinct: jest.fn().mockResolvedValue(['student-task', 'teacher-task'])
}));

const app = express();
app.use(express.json());
app.use('/api', require('../src/routes'));

const token = (groups) => 'Bearer ' + jwt.sign({ username: 'u', groups }, process.env.JWT_SECRET);
const studentsOnly = token(['Abteilungsleitung']);
const everything = token(['Netzwerkteam']);
const get = (path, auth) => request(app).get('/api' + path).set('Authorization', auth);
const post = (path, auth) => request(app).post('/api' + path).set('Authorization', auth).send({});

describe('Authorization on API routes', () => {
    beforeEach(() => {
        jest.clearAllMocks();
        require('../src/domains/registry').getDomain.mockImplementation(() => mockDomain());
    });

    it.each([
        '/identities/asv-teacher', '/identities/asv-teacher/csv', '/investigate/teachers/x', '/logs?task=teacher-task'
    ])('GET %s is forbidden without access to the category', async (path) => {
        expect((await get(path, studentsOnly)).status).toBe(403);
        expect((await get(path, everything)).status).toBe(200);
    });

    it.each(['/identities/asv', '/identities/asv/csv', '/investigate/students/x', '/untis/active-clients'])(
        'GET %s is allowed with access to the category', async (path) => {
            expect((await get(path, studentsOnly)).status).toBe(200);
        });

    it('only executes tasks of accessible categories', async () => {
        expect((await post('/execute/teacher-task', studentsOnly)).status).toBe(403);
        expect((await post('/execute/undeclared-task', studentsOnly)).status).toBe(403);
        expect((await post('/execute/constructor', studentsOnly)).status).toBe(403);
        expect(mockRunTask).not.toHaveBeenCalled();
        expect((await post('/execute/student-task', studentsOnly)).status).toBe(200);
        expect((await post('/execute/teacher-task', everything)).status).toBe(200);
    });

    it.each(['diff', 'sync'])('%s checks the category and rejects pairs that are not configured', async (kind) => {
        expect((await post(`/${kind}/asv-teacher/matrix-teacher`, studentsOnly)).status).toBe(403);
        expect((await post(`/${kind}/asv-teacher/untis`, everything)).status).toBe(404);
        expect((await post(`/${kind}/untis/asv`, everything)).status).toBe(404);
        expect(mockExecute).not.toHaveBeenCalled();
        expect(mockRunTask).not.toHaveBeenCalled();
        expect((await post(`/${kind}/asv/untis`, studentsOnly)).status).toBe(200);
    });

    it('restricts logs and task lists to accessible categories', async () => {
        await get('/logs', studentsOnly);
        expect(mockFind.mock.calls[0][0].task).toEqual({ $in: ['student-task'] });

        const tasks = (await get('/logs/tasks', studentsOnly)).body;
        expect(tasks).toContain('student-task');
        expect(tasks).not.toContain('teacher-task');

        const ui = (await get('/config/ui', studentsOnly)).body;
        expect(ui.tasks.map(t => t.name)).toEqual(['student-task']);
    });

    it('ignores query operators in log filters', async () => {
        await get('/logs?task[$ne]=x', studentsOnly);
        expect(mockFind.mock.calls[0][0].task).toEqual({ $in: expect.any(Array) });
    });

    it.each([{ username: 'u', password: 123 }, { username: { a: 1 }, password: 'x' }])(
        'login rejects non-string credentials', async (body) => {
            expect((await request(app).post('/api/login').send(body)).status).toBe(400);
        });

    it('denies access if no categories are configured', async () => {
        const config = require('../src/config');
        const categories = config.categories;
        config.categories = [];
        try {
            expect((await get('/config/ui', studentsOnly)).status).toBe(403);
            expect((await get('/logs', studentsOnly)).body).not.toHaveProperty('error');
            expect(mockFind.mock.calls[0][0].task).toEqual({ $in: [] });
        } finally {
            config.categories = categories;
        }
    });

    it('limits login attempts with wrong credentials', async () => {
        const attempt = () => request(app).post('/api/login').send({ username: 'u', password: 'x' });
        for (let i = 0; i < 20; i++) expect((await attempt()).status).toBe(401);
        expect((await attempt()).status).toBe(429);
    });
});
