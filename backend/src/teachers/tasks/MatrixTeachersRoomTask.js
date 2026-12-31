const Task = require('../../tasks/Task');
const { getDomain } = require('../../domains/registry');
const { isDevMode, limitInDevMode } = require('../../utils/devMode');
const config = require('../../config');

// Up to this number of members to remove, a run is never considered suspicious
const MIN_SUSPICIOUS_REMOVALS = 10;

/**
 * Maintains the private Matrix space #teachers. Its members are the teachers known to the Schulkonsole.
 * The synx-appservice (project "matrix") derives from it who may invite external contacts,
 * so nobody else may be a member.
 */
class MatrixTeachersRoomTask extends Task {
    constructor() {
        super('matrix-teachers-room');
        this.joinTimeoutMs = 15000;
        this.joinPollMs = 500;
    }

    async execute(parameters = {}) {
        const matrix = getDomain('matrix-teacher');
        const source = getDomain('schulkonsole-teacher');
        if (!matrix || !source) {
            throw new Error('Required domains (matrix-teacher, schulkonsole-teacher) are not available.');
        }

        const logins = (await source.getIdentities()).map(t => t.login).filter(Boolean);
        if (logins.length === 0) {
            throw new Error('Abgebrochen: Die Schulkonsole liefert keine Lehrkräfte. Es wurde nichts geändert.');
        }

        const token = await matrix.ensureAdminToken();
        const domain = matrix.homeserverDomainName;
        const api = (method, path, body) => this.request(matrix.homeserverUrl, token, method, path, body);
        const { user_id: botMxid } = await this.expectOk(api('GET', '/account/whoami'), 'whoami');
        const teachers = new Set(logins.map(login => `@${login.toLowerCase()}:${domain}`));

        const devMode = isDevMode();
        const report = {
            success: true,
            details: { created: [], added: [], removed: [], withoutAccount: [], errors: [] },
            devMode
        };
        const { created, added, removed, withoutAccount, errors } = report.details;

        const alias = `#teachers:${domain}`;
        let roomId = await this.findRoom(api, alias, botMxid);
        if (!roomId) {
            roomId = await this.createRoom(api);
            created.push(alias);
            // In devMode, creating the room is the one permitted change
            if (devMode) return report;
        }

        const members = await this.getMembers(api, roomId);
        const toRemove = [...members].filter(mxid => mxid !== botMxid && !teachers.has(mxid));
        const maxPercent = Number(config.settings?.maxRemovalPercent ?? 10);
        // Negated, so that an invalid setting aborts instead of disabling the check
        if (toRemove.length > MIN_SUSPICIOUS_REMOVALS && !(toRemove.length <= members.size * maxPercent / 100)) {
            throw new Error(`Abgebrochen: ${toRemove.length} von ${members.size} Mitgliedern in ${alias} fehlen in der Schulkonsole `
                + `(erlaubt: ${maxPercent} %). Es wurde nichts geändert. Falls das richtig ist, settings.maxRemovalPercent anheben.`);
        }

        const toAdd = [];
        for (const mxid of teachers) {
            if (members.has(mxid)) continue;
            try {
                if (await this.accountExists(api, mxid)) toAdd.push(mxid);
                else withoutAccount.push(mxid);
            } catch (e) {
                errors.push(e.message);
            }
        }

        // Removals first: they revoke permissions
        const { items } = limitInDevMode([
            ...toRemove.map(mxid => ({ mxid, remove: true })),
            ...toAdd.map(mxid => ({ mxid }))
        ]);

        for (const { mxid } of items.filter(i => i.remove)) {
            try {
                await this.expectOk(api('POST', `/rooms/${encodeURIComponent(roomId)}/kick`,
                    { user_id: mxid, reason: 'Keine Lehrkraft laut Schulkonsole' }), `${mxid} entfernen`);
                removed.push(mxid);
            } catch (e) {
                errors.push(e.message);
            }
        }

        const joins = items.filter(i => !i.remove).map(i => i.mxid);
        if (joins.length > 0) {
            const { joined, failed } = await this.joinUsers(api, domain, roomId, joins);
            added.push(...joined);
            errors.push(...failed);
        }

        report.success = errors.length === 0;
        if (!report.success) report.error = errors[0];
        return report;
    }

    // --- Matrix helpers ---

    async request(homeserverUrl, token, method, path, body) {
        const prefix = path.startsWith('/_synapse/') ? '' : '/_matrix/client/v3';
        const res = await fetch(`${homeserverUrl}${prefix}${path}`, {
            method,
            headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json' },
            body: body === undefined ? undefined : JSON.stringify(body)
        });
        const text = await res.text();
        let data = {};
        try { data = JSON.parse(text); } catch (e) { /* not JSON, see text */ }
        return { ok: res.ok, status: res.status, data, text };
    }

    async expectOk(promise, action) {
        const res = await promise;
        if (!res.ok) throw new Error(`Matrix: ${action} fehlgeschlagen (${res.status}): ${res.text}`);
        return res.data;
    }

    /** Returns the room id, or null if the alias does not exist. */
    async findRoom(api, alias, botMxid) {
        const res = await api('GET', `/directory/room/${encodeURIComponent(alias)}`);
        if (res.status === 404) return null;
        const { room_id: roomId } = await this.expectOk(res, `${alias} suchen`);

        // Any user could claim the free alias, and would then decide who counts as a teacher
        const state = await this.expectOk(api('GET', `/rooms/${encodeURIComponent(roomId)}/state`), `${alias} lesen`);
        const creator = state.find(e => e.type === 'm.room.create')?.sender;
        if (creator !== botMxid) {
            throw new Error(`Abgebrochen: ${alias} wurde von ${creator} angelegt, nicht von ${botMxid}. Bitte prüfen und den Alias freigeben.`);
        }
        return roomId;
    }

    async createRoom(api) {
        const { room_id: roomId } = await this.expectOk(api('POST', '/createRoom', {
            name: 'Kollegium',
            topic: 'Wird von synx gepflegt. Mitglieder dürfen externe Kontakte einladen.',
            visibility: 'private',
            preset: 'private_chat',
            room_alias_name: 'teachers',
            creation_content: { type: 'm.space' },
            // Only synx may add members
            power_level_content_override: { invite: 100 }
        }), '#teachers anlegen');
        return roomId;
    }

    async getMembers(api, roomId) {
        const data = await this.expectOk(api('GET', `/rooms/${encodeURIComponent(roomId)}/joined_members`), 'Mitglieder lesen');
        return new Set(Object.keys(data.joined));
    }

    async accountExists(api, mxid) {
        // Not /register/available: Tuwunel refuses it if registration is disabled
        const res = await api('GET', `/_synapse/admin/v2/users/${encodeURIComponent(mxid)}`);
        if (res.status === 404 && res.data.errcode === 'M_NOT_FOUND') return false;
        const user = await this.expectOk(res, `Konto ${mxid} prüfen`);
        return !user.deactivated;
    }

    /** Joins via Tuwunel admin commands. These run asynchronously, so the result is read from the member list. */
    async joinUsers(api, domain, roomId, mxids) {
        const { room_id: adminRoomId } = await this.expectOk(
            api('GET', `/directory/room/${encodeURIComponent(`#admins:${domain}`)}`), '#admins suchen');

        const failed = [];
        const requested = [];
        for (const mxid of mxids) {
            try {
                // Fails for users who are already invited, the member list shows whether it mattered
                await api('POST', `/rooms/${encodeURIComponent(roomId)}/invite`, { user_id: mxid });
                const txnId = `${Date.now()}_${Math.random().toString(36).substring(2, 11)}`;
                await this.expectOk(api('PUT', `/rooms/${encodeURIComponent(adminRoomId)}/send/m.room.message/${txnId}`,
                    { msgtype: 'm.text', body: `!admin users force-join-room ${mxid} ${roomId}` }), `${mxid} aufnehmen`);
                requested.push(mxid);
            } catch (e) {
                failed.push(e.message);
            }
        }

        const deadline = Date.now() + this.joinTimeoutMs;
        let members = await this.getMembers(api, roomId);
        while (requested.some(m => !members.has(m)) && Date.now() < deadline) {
            await new Promise(resolve => setTimeout(resolve, this.joinPollMs));
            members = await this.getMembers(api, roomId);
        }

        failed.push(...requested.filter(m => !members.has(m)).map(m => `${m} wurde nicht in #teachers aufgenommen`));
        return { joined: requested.filter(m => members.has(m)), failed };
    }
}

module.exports = MatrixTeachersRoomTask;
