# Dockhand MCP

Een eigen MCP-server waarmee Claude via [Dockhand](https://github.com/Finsys/dockhand) je Docker-hosts kan bekijken. Claude kan ook stacks en containers aanmaken of wijzigen, maar alleen nadat jij het plan hebt goedgekeurd.

## Installeren als container

Maak eerst in Dockhand onder je profiel een API-token aan (begint met `dh_`). Dat kan alleen als inloggen in Dockhand aanstaat. Maak daarna een eigen toegangstoken voor de MCP-server:

```bash
openssl rand -hex 32
```

**Via Dockhand:** maak een Git-stack van deze repository met compose-bestand `compose.yaml`, zet bouwen bij deploy aan en vul deze variabelen in. Markeer beide tokens als geheim.

| Variabele | Voorbeeld |
|---|---|
| `DOCKHAND_URL` | `http://192.168.1.10:3000` (niet `localhost`: dat is de container zelf) |
| `DOCKHAND_TOKEN` | `dh_xxx` |
| `MCP_AUTH_TOKEN` | het zelfgemaakte token |

**Via de opdrachtregel:** kopieer `.env.example` naar `.env`, vul hem in en start:

```bash
docker compose up -d --build
```

**In de stack van Dockhand zelf:** neem de service uit `compose.yaml` over, met `build: https://github.com/LtMarx/Dockhand-MCP.git#main` en `DOCKHAND_URL: http://dockhand:3000` (de servicenaam van Dockhand). Een privérepository vraagt bij het bouwen om Git-toegang.

Koppel daarna Claude Code:

```bash
claude mcp add --transport http dockhand http://192.168.1.10:8765/mcp \
  --header "Authorization: Bearer HET_MCP_AUTH_TOKEN"
```

De container heeft geen Docker-socket, volumes of extra rechten nodig. Wie het `MCP_AUTH_TOKEN` heeft, kan ook wijzigingen goedkeuren. Het verkeer is onversleuteld: gebruik hem alleen op je eigen netwerk of via VPN, of zet er een reverse proxy met HTTPS voor. Zet de poort niet open naar internet.

De container heeft een health check die elke 30 seconden kijkt of de server antwoordt. Een storing bij Dockhand telt daarin bewust niet mee; daarvoor is de tool `dockhand_check_connection`.

## Installeren zonder container

Nodig: Node.js 20.3 of nieuwer, op de computer waar Claude draait. Die computer moet Dockhand kunnen bereiken.

```bash
npm ci && npm run build
```

**Claude Code:**

```bash
claude mcp add dockhand --scope user \
  --env DOCKHAND_URL=http://192.168.1.10:3000 \
  --env DOCKHAND_TOKEN=dh_xxx \
  -- node /pad/naar/Dockhand-MCP/dist/index.js
```

**Claude Desktop** (`claude_desktop_config.json`):

```json
{
  "mcpServers": {
    "dockhand": {
      "command": "node",
      "args": ["/pad/naar/Dockhand-MCP/dist/index.js"],
      "env": { "DOCKHAND_URL": "http://192.168.1.10:3000", "DOCKHAND_TOKEN": "dh_xxx" }
    }
  }
}
```

## Instellingen

| Variabele | Betekenis |
|---|---|
| `DOCKHAND_URL` | Adres van Dockhand (verplicht) |
| `DOCKHAND_TOKEN` | API-token; weglaten kan alleen als Dockhand geen login gebruikt |
| `DOCKHAND_ENVIRONMENT` | Standaardomgeving, naam of id; handig bij meerdere hosts |
| `DOCKHAND_WRITE_MODE` | `approve` (standaard), `client` of `off`, zie hieronder |
| `MCP_TRANSPORT` | `stdio` (standaard) of `http`; de container gebruikt `http` |
| `MCP_AUTH_TOKEN` | Verplicht bij `http`, minstens 32 tekens |
| `MCP_PORT` | Poort bij `http`, standaard 8765 |
| `MCP_BIND_IP` | Alleen in `compose.yaml`: het adres van de host waarop de poort opengaat |

## Goedkeuring van wijzigingen

| Stand | Werking |
|---|---|
| `approve` | De server vraagt jou rechtstreeks om akkoord (MCP *elicitation*). Claude kan dit niet zelf beantwoorden. Kan je Claude-app zulke vragen niet tonen, dan gebeurt er niets. |
| `client` | Voor apps zonder elicitation. De eerste aanroep geeft een voorbeeld, de tweede voert uit. **Zwakker:** Claude kan de tweede aanroep zelf doen. De toestemmingsvraag van je app is dan de echte rem, dus kies daar nooit "altijd toestaan" voor de schrijftools. |
| `off` | Alleen lezen; de schrijftools bestaan niet. |

Je ziet het hele compose-bestand of de verschillen, plus de bevindingen van Dockhands eigen controle. Een akkoord geldt één keer, tien minuten, en alleen voor precies dat plan. Is de situatie intussen veranderd, dan vervalt het.

De server weigert altijd:

- een stack aanmaken als de stack of de map al bestaat (Dockhand zou die map wissen);
- volumes of stackbestanden verwijderen, en een draaiende container verwijderen;
- de container of stack van Dockhand zelf wijzigen;
- het compose-bestand van een Git-stack wijzigen;
- compose-bestanden met `include` of `extends` uit een ander bestand, want die inhoud zie je niet;
- losse containers met `privileged`. In een compose-bestand kan het wel; Dockhands controle meldt het dan.

Commando's uitvoeren in containers (`exec`) zit er bewust niet in.

## Goed om te weten

- **De token is krachtig.** In de gratis editie van Dockhand is elke gebruiker beheerder. De goedkeuring zit in deze server, niet in de token: een programma dat de token kan lezen, kan Dockhand rechtstreeks aanspreken. Bewaar hem dus niet in een project waarin Claude vrij commando's mag uitvoeren.
- **Geheimen.** Variabelen die geheim zijn of zo heten, worden verborgen. Dat is een inschatting op naam. Logs en compose-bestanden gaan ongefilterd naar Claude, dus ook een wachtwoord dat daarin staat.
- **Netwerk.** Zonder container opent de server geen netwerkpoort. Als container luistert hij op poort 8765 en weigert hij alles zonder `MCP_AUTH_TOKEN`, behalve `/health`.

## Tools

Alle namen beginnen met `dockhand_`.

**Lezen**

| Tool | Wat |
|---|---|
| `check_connection` | Is Dockhand bereikbaar, werkt het token, welke hosts zijn online |
| `list_environments` | Hosts met overzicht |
| `list_containers`, `get_container`, `get_logs`, `get_stats` | Containers, logs, CPU en geheugen |
| `list_stacks`, `get_stack`, `validate_compose` | Stacks en compose-bestanden |
| `get_deploys` | Deploygeschiedenis en deploylogs |
| `review_git_stack` | Wat een Git-stack bij de volgende deploy krijgt |
| `list_resources`, `get_disk_usage` | Images, netwerken, volumes en schijfgebruik |
| `list_updates`, `list_vulnerabilities`, `list_events`, `get_job` | Updates, kwetsbaarheden, gebeurtenissen, lopende taken |

**Wijzigen, na goedkeuring**

| Tool | Wat |
|---|---|
| `create_stack`, `update_stack`, `stack_action` | Stacks |
| `update_stack_variables` | Variabelen van een bestaande stack |
| `deploy_git_stack` | Nieuwste commit ophalen en deployen |
| `create_container`, `container_action` | Losse containers |
| `scan_images` | Images scannen op kwetsbaarheden |
| `prune_images` | Ongebruikte images opruimen |

`check_updates` vraagt geen goedkeuring: hij raadpleegt alleen de registries en ververst de lijst in Dockhand. In de stand `off` bestaat hij niet.

Draait deze server zelf als Git-stack en laat je Claude die deployen, dan valt de verbinding even weg omdat de container opnieuw start. De deploy loopt in Dockhand door.

## Ontwikkelen

`npm test` bouwt de server en test hem als echt proces tegen een nagebootste Dockhand (`test/mock.ts`, gebaseerd op de broncode van versie 1.0.62).
