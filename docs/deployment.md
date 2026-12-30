# Deployment & Betrieb

## Docker-Architektur

Synx wird als Docker-Container ausgeliefert. Das Image enthält das Backend (Node.js) und das gebaute Frontend (statische Dateien). Die Konfiguration wird als Volume gemountet.

### Produktions-Image (Multi-Stage Build)

Siehe `deploy/app.docker`: Stage 1 baut das Frontend, Stage 2 enthält Backend und gebautes Frontend. Der Container läuft als Benutzer `node` (UID 1000). Die unter `/config` gemounteten Dateien und SSH-Schlüssel müssen für diese UID lesbar sein.

### Produktions-Deployment (`deploy/docker-compose.yml`)

```yaml
services:
  app:
    image: ghcr.io/holgerengels/synx:latest
    ports:
      - "3001:3001"
    volumes:
      - ./config:/config       # Konfiguration (settings.json, *.json)
    extra_hosts:
      - "host.docker.internal:host-gateway"
    depends_on:
      - mongo

  mongo:
    image: mongo:latest
    volumes:
      - mongo-data:/data/db
```

### CI (`.github/`)

- **`ci.yml`**: Tests bei Push auf `main` und bei Pull Requests. Auf `main` wird danach das Image nach GHCR gepusht (`latest` und `sha-<commit>`), dazu wöchentlich ein Neubau für frische Basis-Images.
- **`dependabot.yml`**: wöchentliche Updates für Backend, Frontend und Actions. Neue Versionen werden erst nach 7 Tagen übernommen, Sicherheitsupdates sofort.
- **`dependabot-automerge.yml`**: merged bei jedem Lauf alle offenen, grünen Minor-/Patch-Updates und startet danach `ci.yml`, das den neuen Stand testet und das Image pusht. Major-Updates (und Minor bei 0.x-Sicherheitsupdates) bleiben zur Prüfung offen. Liegengebliebenes holt ein manueller Start unter „Actions“ nach. Die Datei ist in tix, synx, zsl-arbeitshefte-katalog, goplantatree und kmap identisch.

CI rollt nichts aus. Auf dem Server: `docker compose pull app && docker compose up -d app`. Zurück auf einen älteren Stand geht es über den Tag `sha-<commit>`.

Die Tests laufen in CI ohne `config/settings.json`, Tests dürfen also keine lokale Config voraussetzen.

Manuell (Ausnahmefall): `deploy/build_and_push.sh`

## Datenbanken

### MongoDB (Logs & Mock-Daten)

- **Zweck**: Speicherung von Ausführungsprotokollen (SyncLog) und DummyDomain-Daten
- **URI**: Konfiguriert in `settings.json` → `mongodb.uri`
- **Standard**: `mongodb://localhost:27017/synx_logs`
- **Log-Bereinigung**: Automatisch täglich um 3:00 Uhr — `details` werden nach 14 Tagen entfernt, die Log-Metadaten (Task, Trigger, Status, Summary) bleiben erhalten

### PostgreSQL (ASV)

- **Zweck**: Lesender Zugriff auf die ASV-Datenbank
- **Port**: Konfiguriert in `settings.json` → `asv.port`

### MySQL (Untis MultiUser)

- **Zweck**: Lese-/Schreibzugriff auf die Untis-Datenbank
- **Port**: Konfiguriert in `settings.json` → `untis.port`

## Authentifizierung

### LDAP

Synx authentifiziert Benutzer gegen einen LDAP-Server (Active Directory der PaedML):

- **Bind**: Service-Account (`binddn` / `bindpw`) für Gruppenabfragen
- **User-Auth**: Benutzer wird mit DN + Passwort authentifiziert
- **Gruppen**: Nur Mitglieder konfigurierter `allowedGroups` erhalten Zugriff
- **Kategoriefilter**: Pro Kategorie kann der Zugriff auf bestimmte Gruppen oder einzelne User eingeschränkt werden

### JWT

- **Access Token**: Kurzlebig, wird bei jedem API-Call im `Authorization`-Header mitgesendet
- **Refresh Token**: Langlebig, ermöglicht Erneuerung des Access Tokens ohne erneuten Login. Dabei werden Kontostatus und Gruppen neu aus dem LDAP gelesen, entzogene Rechte wirken also spätestens nach einer Stunde.
- **Fehlversuche**: Nach 20 falschen Anmeldungen je IP-Adresse ist der Login 15 Minuten gesperrt.
- **Secrets**: `JWT_SECRET` / `REFRESH_JWT_SECRET` oder `settings.server.jwtSecret` / `refreshJwtSecret` sind Pflicht, sonst startet der Server nicht.

### Mock-Logins

Nur mit `MOCK_DOMAINS=true` (`npm run dev:mock`) verfügbar, unabhängig vom `devMode`.

## Netzwerk

### Externe Systeme

Synx muss netzwerktechnisch folgende Systeme erreichen können:

| System | Protokoll | Bemerkung |
|:---|:---|:---|
| ASV | PostgreSQL (TCP) | Lokales Netzwerk |
| Untis MultiUser | MySQL (TCP) | Lokales Netzwerk |
| WebUntis | HTTPS | Playground oder Produktions-URL |
| Schulkonsole | HTTPS + TLS Client Cert | Internes Netzwerk (PaedML) |
| LDAP/AD | LDAPS (TCP 636) | Internes Netzwerk |
| Mailcow | HTTPS | Eigener Server |
| Moodle | HTTPS | Externes System (ZSL) |
| XWiki | HTTPS | Externes System (ZSL) |
| Nextcloud | SSH | Eigener Server |

### TLS und SSH

| Config | Inhalt |
|:---|:---|
| `paedml.caFile`, `schulkonsole.caFile` | CA-Zertifikat(e) der PaedML als PEM, z. B. `/config/paedml-ca.pem` |
| `nextcloud.hostFingerprint` | Hostkey des Nextcloud-Servers, z. B. `SHA256:…` |

Fehlt ein Wert, verbindet sich Synx ungeprüft und schreibt eine Warnung ins Log. Beim Hostkey enthält sie den gemeldeten Fingerprint. Diesen vor dem Eintragen auf dem Server gegenprüfen: `for f in /etc/ssh/ssh_host_*_key.pub; do ssh-keygen -lf $f; done`.

In `caFile` gehört die ausstellende CA, nicht das Serverzertifikat, denn das der Schulkonsole hat nur eine kurze Laufzeit. Die konfigurierte URL muss einen Namen verwenden, der im Zertifikat steht.

### Docker Networking

Im Docker-Container wird `host.docker.internal:host-gateway` als Extra-Host konfiguriert, um auf Services auf dem Docker-Host zugreifen zu können.

## Reverse Proxy (Caddy)

Caddy übernimmt die SSL-Terminierung und leitet an Port 3001 weiter. Das Caddyfile liegt in der Server-Config, nicht im Repo.

HTML in Logs, Berichten und Toasts wird im Frontend bereinigt (`v-safe-html`, nie `v-html` verwenden). Als zweite Schutzschicht empfehlen sich diese Header:

```
header {
    Content-Security-Policy "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; connect-src 'self' data:; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'"
    X-Content-Type-Options nosniff
    Referrer-Policy same-origin
}
```

## Monitoring

### Logs-Seite

Das Frontend bietet eine dedizierte Logs-Seite, die alle Ausführungen mit Status, Trigger, Dauer und HTML-Summary anzeigt. Filterbar und paginiert.

### Health-Check

```
GET /api/health → { "status": "ok" }
```

### Konsolen-Logs

Das Backend loggt alle Operationen mit Prefix-Tags (`[Domain]`, `[TaskManager]`, `[HookRunner]`, etc.) auf stdout.
