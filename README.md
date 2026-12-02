# VoIP analytika

Webová aplikace pro import nahrávek a přepisů, analýzu hovorů a reporty. Zdroj **Ukázkové hovory** obsahuje fiktivní data za září a říjen 2026. Jeden ukázkový hovor obsahuje českou syntetickou nahrávku vytvořenou pomocí [meSpeak](https://github.com/btopro/mespeak). Zdroj **Importované hovory** se plní samostatně.

## Spuštění

Vyžaduje Node.js 24 nebo novější a npm. Před prvním spuštěním nainstalujte klienta PostgreSQL:

```powershell
npm install
node --env-file-if-exists=.env.local server.mjs
```

Otevřete [http://127.0.0.1:4196/](http://127.0.0.1:4196/). Na Windows lze také spustit `spustit-pilot.cmd`. Výchozí adresa serveru je loopback. Databáze SQLite včetně nahrávek se ukládá do `data/pilot.sqlite`. Volitelně lze nastavit `VOIP_DB` a `PORT`. Pro převod MP3 při přepisu je potřeba `ffmpeg`.

### Docker Compose

V kořeni repozitáře spusťte následující příkaz. Docker ukládá SQLite i nahrávky do pojmenovaného svazku `voipmonitor-analytics_pilot-data`.

```sh
docker compose up -d --build --wait
```

Pro otevření z místní sítě nastavte `VOIP_BIND_IP` na LAN adresu hostitele v souboru `.env` vedle `compose.yaml`. Volitelná proměnná `VOIP_WEB_PORT` mění port na hostiteli. Při naslouchání mimo loopback nastavte `APP_USERNAME` a `APP_PASSWORD_HASH` v `.env.local`; bez přihlášení aplikace na veřejné síti odmítne start. Heslo se ukládá jako scrypt hash a lze ho změnit v **Nastavení zdrojů → Přístup do aplikace**. Relace vyprší po osmi hodinách. Pro provoz přes reverzní proxy použijte externí adresu v `VOIP_PUBLIC_ORIGIN` a zachovejte původní hlavičku Host.

Aplikace může běžet přes HTTP, ale HTTP nešifruje heslo ani přihlašovací relaci při přenosu. Používejte jedinečné heslo a před zadáváním přihlašovacích údajů přes veřejný internet zapněte HTTPS.

Nastavení konektoru patří do `.env.local`. Po jeho změně použijte `docker compose up -d --force-recreate --wait`. Po aktualizaci kódu použijte `docker compose up -d --build --wait`. Svazek se při obnově kontejneru zachová.


## Příprava dat

1. Před exportem odstraňte telefonní čísla, jména a identifikátory ze sloupců CSV, názvů souborů a vyslovených pasáží v audiu. Použijte stejné náhradní ID v CSV a v názvu nahrávky.
2. Exportujte CSV v UTF-8 se sloupci `cdrId` a `calldate`. Podporované oddělovače jsou středník, čárka a tabulátor. Datum bez časové zóny se čte jako čas v Praze. Čas s uvedeným posunem se přepočítá na pražský čas.
3. Pojmenujte soubor například `VPM-1001.wav` pro `cdrId` rovné `VPM-1001`. Při jiném názvu přidejte do CSV sloupec `audio_file`. WAV musí být 16bitový PCM, mono nebo stereo, 8 až 48 kHz. Podporovaný je také MP3.
4. V **Import dat** vyberte CSV a případné WAV. V náhledu přiřaďte sloupce k polím nebo zvolte **Vynechat**. Sloupce označené jako **Kontext pro AI** se ukládají u hovoru a odesílají s přepisem vybranému modelu. Potvrďte **Importovat vybrané sloupce**. Identitu hovoru tvoří dvojice `id_sensor` a `cdrId`. Chybějící WAV lze doplnit opakováním importu. Pilot předpokládá jednu instalaci VoIPmonitoru.

Volitelná pole jsou `id_sensor`, `branch`, `connect_duration` v sekundách, `mos` na škále 0–5, `jitter_ms` a `packet_loss_pct`. Při absenci `connect_duration` použije import `duration`. Přijímá i sloupce VoIPmonitoru `mos_min_mult10`, `a_avgjitter_mult10`, `b_avgjitter_mult10` a `packet_loss_perc_mult1000`. Pokud není uvedený `jitter_ms`, vezme se vyšší z dostupných průměrů obou směrů. Prázdné hodnoty se zachovají jako chybějící.

Příklad je v `examples/cdr.csv` a `examples/VPM-1001.wav`. CSV obsahuje druhý záznam bez WAV, který umožňuje ověřit vyhodnocení pokrytí. CSV může mít 64 MiB a 50 000 řádků. Pro jednu dávku platí nejvýše 60 WAV a 96 MiB včetně hlaviček. Jeden WAV má limit 32 MiB a 60 minut.

### Nahrávky bez CSV

V **Import dat** lze vložit ZIP s WAV/MP3 nebo načíst soubory z nastaveného SFTP, FTPS či FTP serveru. Pro samostatné soubory se ID bere z názvu bez přípony a datum z časové značky v ZIPu nebo z data změny souboru na vzdáleném serveru. Toto datum nemusí být skutečný čas hovoru, pokud ho exportní systém při kopírování změnil. U SFTP se při prvním testu zobrazí fingerprint serveru; před uložením ho ověřte. FTP bez TLS přenáší heslo nešifrovaně, preferujte SFTP nebo FTPS.

Importované originály aplikace nemaže ze vzdáleného serveru. Kopie zůstane v trvalém Docker svazku aplikace a je dostupná v detailu hovoru i při pozdějším přepisu. ZIP může mít nejvýše 96 MiB, obsahovat 60 audio souborů a po rozbalení zabrat nejvýše 256 MiB. Nahrávka má limit 32 MiB a 60 minut. Aplikace zvuk automaticky neanonymizuje.

### Hotové přepisy z CSV

Uložte jeden hovor na řádek podle vzoru `examples/transcripts.csv`. Náhled předvyplní běžné názvy jako `cdr_id`, `cdr_started_at` a `transcription`. Vlastní názvy přiřaďte v náhledu. U už načteného hovoru stačí ID a přepis. Pokud se stejné ID vyskytuje na více sondách, přiřaďte také ID sondy. Importovaný přepis můžete otevřít a vyhledat ihned.

## Přímý import z VoIPmonitoru

Zkopírujte `pilot.env.example` do `.env.local`. Nastavte adresu GUI včetně případného podadresáře, například `https://voipmonitor.example.cz/voipmonitor`, a místní účet VoIPmonitoru s oprávněním číst CDR a nahrávky. Do `VOIPMONITOR_URL` lze zadat také adresu zakončenou `admin.php`, `index.php` nebo `php/api.php`. Server posílá přihlašovací údaje v těle formulářového POST požadavku. Pro připojení použijte HTTPS. Soubor `.env.local` a databáze s audiem jsou vyloučené z Gitu.

Po restartu otevřete **Import dat → Přímý import z VoIPmonitoru** a vyberte období až 31 dní. Volitelně zadejte ID sondy. Volba **Stáhnout WAV** přidá dostupné nahrávky spojených hovorů v podobě uložené ve VoIPmonitoru. Pro anonymizovaný pilot lze připojit testovací instalaci s odpovídajícími nahrávkami. Základní import ukládá ID, čas, sondu a dostupné metriky. Pole s telefonními čísly, SIP Call-ID a IP adresami se neukládají.

Import běží na pozadí po dnech přes `getVoipCalls` a `getVoiceRecording`. Při chybě zvuku zůstane CDR uložený. Opakováním importu se doplní chybějící WAV. Při opakování zůstávají uložené výsledky analýzy a CDR se stejným `id_sensor` a `cdrId` se nezduplikují. Zadávejte interval v místním čase instalace VoIPmonitoru. Pro údaje bez časového posunu pilot předpokládá Evropu/Prahu.

Při `VOIPMONITOR_QOS=1` se navíc aplikace pokusí doplnit MOS, jitter a ztrátovost z dokumentovaného výpisu CDR přes přihlášenou relaci. Dostupnost závisí na verzi a oprávnění účtu. Pokud se rozšířený výpis nepodaří, stav importu zobrazí upozornění a základní import pokračuje. [VoIPmonitor Web API](https://www.voipmonitor.org/doc/WEB_API)

## Přepisy z 3CX přes PostgreSQL

3CX Data Connector může zapisovat data hovorů do samostatné PostgreSQL databáze, kterou může číst také Grafana. V **Nastavení zdrojů** zadejte host, port (obvykle `5432`), název databáze, schema, uživatele a heslo. Poté načtěte tabulky a vyberte tabulku a sloupce pro ID hovoru, datum a přepis. Volitelně lze mapovat ID sondy, délku a pobočku. Databázový účet potřebuje oprávnění `SELECT` na vybranou tabulku.

V **Import dat → Načíst přepisy z 3CX PostgreSQL** vyberte období. Aplikace čte pouze vybranou tabulku, uloží přepisy do lokální analytiky a zpřístupní je pro analýzu AI, přehledy, reporty a CSV export. Připojení je typu PostgreSQL; 3CX Data Connector přenáší data do databáze podle konfigurace a intervalu nastaveného v 3CX.

V **Nastavení zdrojů** lze uložit přístup k API VoIPmonitoru. Poskytovatel AI, model, API klíč a vlastní pokyny pro analýzu se nastavují zvlášť v **Nastavení AI**. Podporované jsou OpenAI, Grok, Ollama i vlastní OpenAI kompatibilní API. Klíče ani hesla se z API nastavení nevracejí do prohlížeče; prázdné pole při uložení zachovává již uložené tajemství.

Stavové tlačítko v hlavičce ověřuje VoIPmonitor načtením krátkého seznamu CDR, PostgreSQL dotazem `SELECT 1` a AI přes seznam modelů poskytovatele. AI kontrola neodesílá přepis ani nespouští placenou analýzu. Model se po změně poskytovatele předvyplní na aktuální výchozí model dané služby.

## AI analýza přes API

V **Nastavení AI** lze uložit více poskytovatelů a profilů (OpenAI, Grok, Ollama a vlastní OpenAI kompatibilní API). V sekci **AI analýza** se potom vybírá, který dostupný model použít pro danou dávku nebo hovor. Stávající konfigurace přes `.env.local` zůstává podporovaná i pro ostatní poskytovatele a lokální Whisper. Vyberte model s podporou strukturovaného výstupu JSON Schema.

| Poskytovatel | Proměnné | Výchozí model |
| --- | --- | --- |
| OpenAI | `OPENAI_API_KEY`, volitelně `OPENAI_MODELS` | `gpt-6-luna` |
| Google Gemini | `GEMINI_API_KEY`, volitelně `GEMINI_MODELS` | `gemini-4-hydrogen` |
| xAI Grok | `XAI_API_KEY`, volitelně `XAI_MODELS` | `grok-4.7` |
| Groq | `GROQ_API_KEY`, volitelně `GROQ_MODELS` | `openai/gpt-oss-20b` |
| Vlastní OpenAI kompatibilní server | `CUSTOM_AI_URL`, `CUSTOM_AI_MODELS`, volitelně `CUSTOM_AI_API_KEY` | |
| Ollama | `OLLAMA_URL`, `OLLAMA_MODELS`, volitelně `OLLAMA_API_KEY` | |

Lokální poskytovatele lze nastavit přímo ve webu v **Nastavení AI**. U Ollamy zadejte její základní adresu, například `http://192.168.88.50:11434`, a model, který je na jejím serveru dostupný (například `qwen3:8b`). Aplikace použije nativní Ollama Chat API. Pro jiný server zadejte OpenAI kompatibilní základní URL, například `http://ai-server:1234/v1`, název modelu a případný API klíč. Adresa musí být dosažitelná z Docker kontejneru aplikace; `localhost` uvnitř kontejneru označuje tento kontejner. Tlačítko stavu ověřuje dostupnost služby i zvoleného modelu bez odeslání přepisu. Lokální modely nepoužívají placený API tarif; spotřeba vlastního hardwaru a elektřiny se neúčtuje aplikací. Klíče zůstávají v konfiguraci serveru.

Po restartu otevřete **AI analýza**. Vyberte poskytovatele a model a spusťte analýzu čekajících hovorů nebo test na fiktivním přepisu. Stejné modely lze vybírat v detailu hovoru. Modelu se předávají přepis a výslovně zvolený kontext. Výsledkem je téma, konkrétní důvod, požadavek, výsledek hovoru, souhrn a sentiment odhadnutý z textu. Přepis zůstává k dispozici při selhání analýzy. Pro provoz s citlivými daty a účtovaným API zajistěte přístup k webu vhodným přihlášením před reverzní proxy.

Na stránce **AI analýza** lze tlačítkem **Přerušit analýzu** zrušit čekající dávku a požádat o ukončení aktuálního požadavku. Již přijatý požadavek může poskytovatel dokončit a naúčtovat. Aplikace ukládá počty tokenů z odpovědí modelů a v přehledu ukazuje cenu podle známých sazeb. U Ollamy ukazuje objem tokenů zpracovaných bez placeného API a orientační cenu stejného objemu podle GPT-6 Luna. To není nižší spotřeba tokenů; skutečné náklady lokálního hardwaru a elektřiny se nepočítají.

V **Nastavení zdrojů → Správa dat a úložiště** přihlášený správce vidí velikost databáze, nahrávek a volné místo svazku. Ruční vyčištění importovaných dat vyžaduje opsat potvrzovací frázi; smaže importované hovory, nahrávky a historii spotřeby, ale ponechá nastavení zdrojů, AI, přihlašovací údaje i ukázková data. Přihlášení žádný reset nespouští.

## Role a účty

Účet správce může v **Nastavení zdrojů → Uživatelé a role** zakládat účty, přepínat roli mezi administrátorem a uživatelem, nastavit nové heslo a účet odstranit. Aplikace nedovolí odebrat ani změnit roli posledního správce. Uživatelé mají čtecí přístup k přehledům, hovorům, přepisům, nahrávkám a exportům; import, AI úlohy, změny dat, nastavení zdrojů a AI a reset jsou dostupné pouze správci. Oprávnění se kontrolují také na serverovém API.

Při prvním spuštění verze s rolemi se stávající účet správce převede na účetní seznam v nastavení aplikace; stávající heslo a data zůstanou zachované. Přihlašovací údaje z `APP_USERNAME` a `APP_PASSWORD_HASH` slouží pro založení prvního správce, pokud databáze ještě neobsahuje účetní seznam.

Pro samostatné WAV/MP3 nastavte v **Nastavení AI → Přepis nahrávek** samostatný převod zvuku na text. K dispozici je lokální whisper.cpp, OpenAI `gpt-transcribe`, xAI Grok Speech to Text, Groq Whisper Large v3/Turbo a vlastní OpenAI kompatibilní endpoint. Následně lze přepis vyhodnotit jiným poskytovatelem/modelovým profilem v AI analýze. Klíče OpenAI, xAI a Groq lze sdílet s příslušným profilem Nastavení AI; alternativně se zadávají samostatně pro přepis. Ruční test API odešle jen deset sekund syntetického ticha a může způsobit minimální poplatek.

Při konfiguraci přes prostředí zůstává podporováno `WHISPER_URL` pro whisper.cpp, `WHISPER_LANGUAGE` pro jazyk a `GROQ_API_KEY` pro Groq. Přepisovací API klíč lze také uložit bezpečně v nastavení aplikace.

[OpenAI](https://developers.openai.com/api/docs/guides/structured-outputs) · [Gemini](https://ai.google.dev/gemini-api/docs/openai) · [xAI](https://docs.x.ai/developers/model-capabilities/text/structured-outputs) · [Groq](https://console.groq.com/docs/structured-outputs) · [Ollama](https://docs.ollama.com/capabilities/structured-outputs)

## Data pro reporty

Mapa důvodů volání umožňuje rozbalit témata, vidět četnost důvodů a požadavků a otevřít přesný výběr hovorů. Četnosti vycházejí z uložených výsledků. Shodné popisky se slučují bez ohledu na velikost písmen, diakritiku a interpunkci.

`GET /api/report` poskytuje časovou řadu, pokrytí, srovnání a mapu. `GET /api/calls` poskytuje seznam a stránkování. `GET /api/calls/<key>` poskytuje detail. `GET /api/export.csv` exportuje hovory, volitelně s přepisy při `includeTranscript=1`. `GET /api/export/report.csv` exportuje souhrn za aktuální období včetně počtů podle témat, důvodů a požadavků. Filtry zahrnují `dataset`, `from`, `to`, `branch`, `topic`, `sentiment`, `q` a výběr z mapy pomocí `labelType` a `label`.

## Export analýzy do CRM

Správce nastavuje cílovou URL, autorizační hlavičku a volitelný token v samostatné kartě **Nastavení exportů**. JSON šablona definuje tělo požadavku pro konkrétní REST API CRM. Dostupné proměnné zahrnují `{{call.cdrId}}`, `{{call.startedAt}}`, `{{analysis.summary}}`, `{{analysis.reason}}`, `{{analysis.request}}`, `{{analysis.outcome}}`, `{{analysis.topic}}`, `{{analysis.sentiment}}` a `{{transcript}}`. V šabloně se proměnné nahrazují jako text; celý přepis je dostupný jen po zapnutí příslušného přepínače. Nahrávka se neposílá.

Jako alternativu lze nastavit přímý databázový cíl PostgreSQL, MySQL nebo Microsoft SQL Server. Export používá tabulku se standardními sloupci pro hovory a analýzy: `call_key`, `cdr_id`, `started_at`, `sensor`, `branch`, `duration_seconds`, `analysis_title`, `summary`, `reason`, `request_text`, `outcome`, `topic`, `sentiment`, `model`, `provider`, `transcript` a `exported_at`. `call_key` je primární klíč a opakovaný export aktualizuje stejný řádek. Lze zadat host, port, databázi, schéma, tabulku, uživatele, heslo a TLS. MySQL používá vybranou databázi jako schéma. Tlačítko **Ověřit připojení a tabulku** ověří přístup a sloupce; s volbou **Vytvořit tabulku, pokud chybí** tabulku vytvoří. Schéma musí předem existovat. Bez vytváření tabulky stačí právo pro připojení, zápis (`INSERT`, `UPDATE`) a čtení metadat tabulek. Pro automatické vytvoření je potřeba také `CREATE TABLE`. Stav DB konektoru se zobrazuje v horním panelu připojení.

U dokončené analýzy importovaného hovoru správce ručně zvolí **Odeslat do CRM**. Požadavek je `POST` JSON a obsahuje hlavičku `Idempotency-Key` s jedinečným identifikátorem pokusu. Aplikace uchovává stav a HTTP kód posledního pokusu; úspěšný export vyžaduje při opakování potvrzení. Pokud CRM vyžaduje jiné mapování nebo další workflow, lze použít jeho endpoint přímo nebo transformační mezivrstvu Make/n8n.

## Ověření

```powershell
node --test
```

Testy ověřují ruční import, mapování CSV, doplnění WAV, agregace v reportu a integrace se simulovanými odpověďmi poskytovatelů. Test VoIPmonitoru používá simulovanou instalaci včetně rozšířeného CDR API.
