# Dockhand MCP

Een eigen MCP-server waarmee Claude via [Dockhand](https://github.com/Finsys/dockhand) je Docker-hosts kan bekijken. Claude kan ook stacks en containers aanmaken of wijzigen, maar alleen nadat jij het plan hebt goedgekeurd.

## Installeren

Nodig: Node.js 20.3 of nieuwer, op de computer waar Claude draait. Die computer moet Dockhand kunnen bereiken.

```bash
npm ci && npm run build
```

Maak in Dockhand onder je profiel een API-token aan (begint met `dh_`). Dat kan alleen als inloggen in Dockhand aanstaat.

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
- **Alleen lokaal.** De server draait via stdio en opent geen netwerkpoort.

## Tools

Lezen: `dockhand_list_environments`, `_list_containers`, `_get_container`, `_get_logs`, `_get_stats`, `_list_stacks`, `_get_stack`, `_validate_compose`, `_list_resources`, `_list_updates`, `_list_events`, `_get_job`.

Wijzigen: `dockhand_create_stack`, `_update_stack`, `_stack_action`, `_create_container`, `_container_action`.

## Ontwikkelen

`npm test` bouwt de server en test hem als echt proces tegen een nagebootste Dockhand (`test/mock.ts`, gebaseerd op de broncode van versie 1.0.62).
