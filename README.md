# Free API Router

여러 무료 LLM API를 하나의 로컬 OpenAI 호환 엔드포인트로 묶습니다. 한 곳의 사용량이 떨어지면 다음 제공자로 자동 전환하고, 한도가 리셋되면 다시 우선순위 1번으로 돌아갑니다. 정식 Immersive Translate 확장(1.35.4 기준)의 **Custom AI** 서비스에 그대로 연결합니다. 확장은 수정하지 않습니다.

```
Immersive Translate (Custom AI)
   │  POST /v1/chat/completions, Bearer <로컬 토큰>
   ▼
127.0.0.1:48735 free-api-router ── 1순위 Groq ──429──► 2순위 Cloudflare ──소진──► 3순위 Gemini …
```

- 런타임 의존성 없음. Node 24(또는 22.18+)의 TypeScript 직접 실행을 사용합니다. `npm install` 없이 실행됩니다.
- API 키는 이 프로세스에만 있고, 확장에는 로컬 토큰만 들어갑니다.
- 사용량 카운터와 쿨다운은 `state.json`에 저장돼 재시작 후에도 유지됩니다.
- 터미널 없이 쓰려면 [데스크톱 앱](#데스크톱-앱-트레이)을 쓰세요. 설정·작동 테스트를 창에서 하고, 닫으면 트레이로 숨습니다.

![상태 탭: 1순위 Groq가 일일 한도를 다 써서 리셋 시각까지 쉬고, 다음 순위가 요청을 받는 모습](docs/images/status.png)

## 빠른 시작

1. 쓸 제공자의 키를 발급합니다([무료 API 가이드](docs/free-api-guide.md)). 제공자당 계정은 하나만 쓰세요.
2. 키를 사용자 환경변수로 저장합니다. 새 터미널부터 적용됩니다.

   ```powershell
   setx GROQ_API_KEY "gsk_..."
   ```

   ```powershell
   setx CLOUDFLARE_API_TOKEN "..."
   ```

3. 설정 파일을 만들고 위치를 확인합니다. 처음 실행하면 토큰이 든 빈 설정이 생성됩니다.

   ```powershell
   npm run config-path
   ```

4. `config.example.json`의 `providers`를 그 파일에 복사한 뒤 수정합니다. 기본 위치는 `%LOCALAPPDATA%\free-api-router\config.json`입니다. `authToken`은 지우지 마세요. Cloudflare의 `accountId`도 채웁니다.
5. 설정을 검사합니다. 네트워크 호출은 하지 않습니다.

   ```powershell
   npm run check
   ```

6. 라우터를 시작합니다.

   ```powershell
   npm start
   ```

7. 확장 쪽 API 키로 쓸 토큰을 출력합니다.

   ```powershell
   npm run token
   ```

### Immersive Translate 설정

| 항목 | 값 |
|---|---|
| 번역 서비스 | **Custom AI** (또는 OpenAI 사용자 지정) |
| API URL | `http://127.0.0.1:48735/v1/chat/completions` |
| API Key | `npm run token` 출력값 |
| 모델 | 사용자 정의 모델 `auto` 추가 후 선택. 제공자 id(예: `groq`)를 넣으면 그 제공자만 사용합니다(테스트용). |
| 요청당 문단 수 | 기본 4 유지. 늘리면 하루 요청 수는 줄지만 누락·정렬 오류가 늘어납니다. |
| 초당 요청 수 | 2~3. 너무 높으면 분당 한도에 빨리 닿습니다. |

포트 `11434`, `1234`는 쓰지 마세요. 확장의 DNR 규칙이 이 포트로 가는 요청의 Origin 헤더를 덮어써서 라우터가 거부합니다.

### World Story Studio 설정

World Story Studio → AI 공동 창작 설정 → 공급자 **커스텀 API** → API 연결에서 `Free API Router (이 PC)` 프리셋을 누르고 키만 넣습니다. 같은 로컬 토큰과 제공자 키를 그대로 씁니다.

| 항목 | 값 |
|---|---|
| 커스텀 API 주소 | `http://127.0.0.1:48735/v1` (`…/v1/chat/completions`도 됨) |
| 커스텀 API 키 | 위와 같은 로컬 토큰 |
| 모델 | `story` (아래 프로필). `auto`·제공자 id도 고를 수 있습니다. |
| 초당 최대 요청 | 1 |
| 답변당 최대 새 문단 | 0 (앱 기본, 한 번에 약 3,000자) |

World Story Studio 요청은 번역과 달리 길고(2만 토큰 이상) JSON 한 개를 답으로 받습니다. 그래서 `story` 프로필을 따로 둡니다.

- 같은 제공자(주소·키·한도·쿨다운 공유)를 프로필 순서대로 씁니다. 기본 순서는 긴 문맥에 강한 Gemini → Cloudflare → OpenRouter → Cohere → 직접 입력 → Groq → Zhipu/Z.ai → NVIDIA입니다.
- 제공자별 모델을 프로필에서만 바꿀 수 있습니다(비우면 제공자 모델).
- 시도당 대기 기본 120초, 요청 전체 상한 300초. 다중 문단 형식 검증은 끕니다.
- JSON 모드: 앱이 `response_format`(json_object·json_schema)을 보내면 제공자에는 `{"type":"json_object"}`만 전달합니다(스키마는 제공자마다 지원이 달라 넘기지 않음). 4xx로 거절한 제공자는 같은 요청을 형식 없이 다시 보내고, 라우터를 다시 시작할 때까지 그 제공자·모델에는 JSON 모드를 보내지 않습니다(`json_mode_unsupported` 로그). `auto`와 제공자 id 요청은 지금처럼 `response_format`을 버립니다.
- 설정 화면 **확장 연결** 탭의 `story 프로필`에서 켜고 끄기·순서·모델·대기를 바꾸고 저장하면 바로 적용됩니다. `기본값으로`는 파일에서 프로필을 지워 기본값으로 돌립니다.

## 데스크톱 앱 (트레이)

`FreeApiRouter.exe`가 라우터(Node)를 띄우고 설정 화면을 창으로 보여 줍니다. 상태, 제공자 설정, 작동 테스트, 확장 연결, 로그 5개 탭이 있습니다. 터미널에서 실행할 때도 `npm run ui-url`이 출력하는 주소를 브라우저로 열면 같은 화면을 쓸 수 있습니다.

| 제공자 설정 | 확장 연결 |
|---|---|
| ![제공자 설정 탭](docs/images/providers.png) | ![확장 연결 탭](docs/images/connect.png) |

README의 화면은 가짜 키와 임의 사용량을 넣은 예시 데이터로, 포트 48799에서 띄워 찍었습니다.

필요한 것:

- Windows 10/11 x64
- [.NET 10 Desktop Runtime](https://dotnet.microsoft.com/download/dotnet/10.0)
- WebView2 Runtime(Windows 11에는 기본 포함). 없으면 설정 화면을 기본 브라우저로 엽니다.
- Node.js 22.18 이상(권장 24). exe 옆 `node\node.exe`나 `node.exe`가 있으면 그것을 먼저 쓰고, 없으면 `PATH`와 `C:\Program Files\nodejs`에서 찾습니다.

빌드 없이 쓰려면 [Releases](https://github.com/WackyGameStudio/free-api-router/releases)에서 `FreeApiRouter-v<버전>-win-x64.zip`을 받아 압축을 풀고 `FreeApiRouter.exe`를 실행합니다. 위 런타임은 zip에 들어 있지 않습니다. 서명하지 않은 exe라 처음 실행할 때 SmartScreen 경고가 뜰 수 있습니다.

직접 빌드하려면 .NET 10 SDK가 필요합니다.

```powershell
npm run build:desktop
```

결과물은 `dist\desktop\FreeApiRouter.exe`와 `dist\desktop\router\`입니다. 앱은 exe 옆의 `router` 폴더를 실행하므로 둘을 함께 옮기세요. 다시 빌드하면 `dist\desktop`의 생성물을 지우고 새로 만들지만, `node\`와 `node.exe`는 남깁니다.

동작:

- 창을 닫으면(X) 트레이로 숨습니다. 처음 한 번은 알림을 띄웁니다. 트레이 아이콘을 누르면 다시 열리고, 종료는 트레이 우클릭 → **종료**로만 합니다.
- 트레이 메뉴: 열기, 현재 상태, 라우터 재시작, 설정 폴더 열기, Windows 시작 시 실행, 종료.
- **Windows 시작 시 실행**은 기본 꺼짐입니다. 켜면 `HKCU\Software\Microsoft\Windows\CurrentVersion\Run`에 `"<exe 경로>" --minimized`를 등록해 창 없이 트레이로 시작합니다. exe를 옮겼다면 껐다가 다시 켜세요.
- 이미 실행 중일 때 exe를 다시 실행하면 새로 뜨지 않고 기존 창을 앞으로 가져옵니다.
- 같은 포트에서 터미널로 띄운 라우터(`npm start`)가 이미 돌고 있으면 새로 띄우지 않고 그쪽에 연결합니다. 이때 앱을 종료해도 그 라우터는 계속 실행됩니다.
- 라우터가 비정상 종료되면 1분에 3번까지 자동으로 다시 띄웁니다. 앱이 강제 종료돼도 라우터 프로세스는 함께 종료됩니다.
- 라우터가 시작하지 못하면(설정 오류 등) 창에 원인과 **다시 시도** 버튼을 보여 줍니다.
- 설정과 사용량은 CLI와 같은 `%LOCALAPPDATA%\free-api-router\`(`config.json`, `state.json`)를 씁니다. 창의 브라우저 캐시는 같은 폴더의 `webview2\`에 저장됩니다. `FAR_DATA_DIR`, `FAR_PORT` 환경변수도 똑같이 적용됩니다.

## 전환 규칙

제공자는 설정 순서대로 시도합니다. 사용 가능한 가장 앞 순위로 보내므로 1순위가 살아 있는 동안은 계속 1순위를 씁니다.

| 업스트림 응답 | 동작 |
|---|---|
| 200 정상 | 반환. `usage`로 토큰을 집계합니다. `x-ratelimit-remaining-requests: 0` 같은 헤더가 있으면 미리 쉽니다. |
| 429 분당 한도 | `Retry-After`/`x-ratelimit-reset*`/본문의 `retryDelay`·`try again in`까지 쉬고, 없으면 30초부터 두 배씩(최대 15분) 늘립니다. |
| 429 일·월 한도, 402, 할당량 403, Cloudflare `daily free allocation` | 같은 주기에서 처음 한 번만 제공자의 힌트 시각을 믿고, 그 뒤로는 리셋 경계(UTC 자정, Gemini는 태평양 자정, 월 한도는 매월 1일 UTC)까지 끕니다. |
| 401, 403(권한), 404, 410 | 재시작이나 설정 수정 전까지 끕니다(키·모델·URL 오류, 410은 서비스가 끝난 모델). |
| 400·422 등 기타 4xx | 이 요청만 다음 제공자로 넘기고 쉬지 않습니다. 모두 4xx면 그 오류를 돌려줍니다. |
| 5xx, 네트워크 오류, 시간 초과 | 30초부터 두 배씩(최대 10분) 쉽니다. |
| 빈 답변, `<think>`만 있는 답 | 이 요청만 다음 제공자로 넘깁니다. |
| 다중 문단 형식 불일치 | `[[pN]]` 마커가 빠지거나 `%%` 구분자 수가 다르면 다음 제공자로 재시도합니다. 전부 어긋나면 첫 답을 `X-FAR-Warning` 헤더와 함께 돌려주고, 확장 자체 복구에 맡깁니다. |
| 전부 사용 불가 | 가장 빨리 풀리는 시각이 `maxWaitMs`(기본 30초) 안이면 기다리고, 아니면 `429` + `Retry-After`. 키가 하나도 없으면 `503`. |

- 로컬 카운터(`rpm`, `rpd`, `tpm`, `tpd`, `rpmonth`)에 닿은 제공자는 호출하지 않고 건너뜁니다.
- 앞 순위가 `concurrency`만큼 처리 중일 뿐이면 다음 순위로 넘기지 않고 빈 슬롯을 기다립니다(`maxWaitMs`까지). 하위 제공자의 한도를 아끼기 위해서입니다. `spillOver: true`면 바로 넘깁니다.
- 429와 네트워크 오류는 일·월 요청 수에 세지 않습니다. 분당 창에는 셉니다.
- 프롬프트 글자 수 ÷ 4(토큰 수의 하한)가 제공자의 `tpm`보다 크면 그 제공자는 호출하지 않고 건너뜁니다(`skipped:too_large`, 쿨다운 없음). 모든 제공자가 그렇다면 `413 request_too_large`.

## 설정 필드

상위 필드:

| 필드 | 기본값 | 설명 |
|---|---|---|
| `authToken` | 자동 생성 | 확장에 넣는 로컬 토큰(32자 이상). 환경변수 `FAR_AUTH_TOKEN`이 우선합니다. |
| `port` | `48735` | 항상 `127.0.0.1`에만 바인딩합니다. 환경변수 `FAR_PORT`가 우선합니다. |
| `requestDeadlineMs` | `95000` | 요청 하나의 전체 상한. 확장의 AI 요청 타임아웃(101초)보다 짧게 둡니다. |
| `maxWaitMs` | `30000` | 모든 제공자가 잠시 막혔을 때 기다리는 최대 시간. |
| `validateOutput` | `true` | 다중 문단 형식 검증 후 재시도. |
| `spillOver` | `false` | 앞 순위가 바쁠 때 기다리지 않고 다음 순위로 보냅니다. 빨라지지만 하위 제공자 한도를 더 씁니다. |
| `allowedOrigins` | `[]` | 확장 Origin(`chrome-extension://…`, `moz-extension://…`) 외에 허용할 정확한 Origin. |
| `profiles` | `story` 기본값 | 모델 이름으로 고르는 경로. 아래 프로필 필드 참고. `story`가 없으면 기본 `story`를 씁니다. |

프로필 필드(`profiles[]`):

| 필드 | 설명 |
|---|---|
| `id` | 클라이언트가 `model`에 넣는 이름. `auto`나 제공자 id와 겹칠 수 없습니다. |
| `label` | 표시 이름. |
| `providers` | 쓸 제공자 id를 시도 순서대로. 없는 id는 경고 후 무시합니다. |
| `models` | `{ "제공자 id": "모델" }`. 이 프로필에서만 모델을 바꿉니다. |
| `timeoutMs` | 시도당 업스트림 대기(5000~300000). 없으면 제공자 값. |
| `requestDeadlineMs` | 요청 전체 상한(10000~300000). 없으면 상위 값. |
| `validateOutput` | 다중 문단 형식 검증. 기본 `false`. |
| `jsonMode` | 클라이언트가 JSON을 요청하면 `response_format: json_object`를 전달. 기본 `true`. |

제공자 필드:

| 필드 | 설명 |
|---|---|
| `id` | 고유 이름. 모델 칸에 넣으면 그 제공자로 고정합니다. `auto`는 예약어입니다. |
| `preset` | `groq`, `cloudflare`, `openrouter`, `gemini`, `cohere`, `zhipu`, `zai`, `nvidia`, `custom` |
| `baseUrl` | preset의 주소를 덮어씁니다. `custom`이면 필수. 끝의 `/chat/completions`는 자동으로 제거합니다. |
| `accountId` | Cloudflare 계정 ID. |
| `apiKeyEnv` / `apiKey` | 환경변수 이름(권장) 또는 키 원문. 키가 없으면 그 제공자는 건너뜁니다. |
| `model` | 업스트림 모델 ID. 확장이 보낸 `model`은 무시합니다. |
| `limits` | `rpm`, `rpd`, `tpm`, `tpd`, `rpmonth`. preset 기본값 위에 덮어쓰며, `null`이면 그 기본값을 지웁니다. |
| `reset` | 일일 카운터 리셋 기준. `utc` 또는 `pacific`. |
| `concurrency` | 동시 요청 수(1~16). |
| `timeoutMs` | 업스트림 응답 대기(기본 60000). |
| `extraBody` | 요청 본문에 더할 값. 예: `{"reasoning_effort": "low"}`. `model`, `messages`, `stream`은 지정할 수 없습니다. |
| `headers` | 추가 헤더. `Authorization`, `Content-Type`은 지정할 수 없습니다. |
| `enabled` | `false`면 사용하지 않습니다. |

## 제공자 메모 (2026-11-26 확인)

키 발급 절차, 추천 모델, 권장 한도, 약관·개인정보는 [무료 API 가이드](docs/free-api-guide.md)에 정리했습니다. 무료 한도는 자주 바뀝니다. 라우터는 실행 중에 429와 헤더로 실제 한도를 따라갑니다.

| 제공자 | 무료 한도 | 예시 모델 |
|---|---|---|
| Groq | 조직 단위, gpt-oss 30 RPM·1K RPD·8K TPM·200K TPD | `openai/gpt-oss-120b` + `reasoning_effort: low` |
| Cloudflare Workers AI | 10,000 Neurons/일(00:00 UTC), 300 RPM | `@cf/google/gemma-4-26b-a4b-it` (하루 약 500요청) |
| OpenRouter | `:free` 합산 20 RPM, 50 RPD(누적 10 credits 구매 시 1,000) | `google/gemma-4-31b-it:free` |
| Gemini API | 프로젝트 단위, 태평양 자정 리셋. 15 RPM·500 RPD `[2차]` | `gemini-3.5-flash-lite`. **무료 사용분은 학습·사람 검토에 쓰임** |
| Cohere | 20 RPM, 1,000회/월 | 약관상 개인 용도 금지 조항이 있어 예시에서 꺼 둠 |
| Z.ai / Zhipu | GLM-4.7-Flash 무료, 동시 1 `[2차]` | `glm-4.7-flash` + `thinking: disabled` |
| NVIDIA | 최대 40 RPM, 10,000회/일 | 모델 교체가 잦아 **목록**으로 선택. 입력이 기록·학습에 쓰임 |

예시 모델도 사라질 수 있습니다. 2026-11에만 `@cf/qwen/qwen3-30b-a3b-fp8`(410), `z-ai/glm-4.7-flash:free`(목록에서 삭제), Groq `llama-3.3-70b-versatile`(무료 종료)이 빠졌고 `gemini-2.5-flash`는 deprecated입니다.

## 엔드포인트

`/healthz`를 뺀 모든 요청에 `Authorization: Bearer <토큰>`이 필요합니다.

| 메서드 | 경로 | 설명 |
|---|---|---|
| GET | `/healthz` | 생존 확인(인증 없음) |
| GET | `/v1/models` | `auto`, 프로필 id(`story` 등), 사용 가능한 제공자 id |
| GET | `/v1/status` | 제공자별 사용량, 쿨다운 사유, 해제 시각. 키는 절대 포함하지 않습니다. |
| POST | `/v1/chat/completions` | OpenAI Chat Completions. `stream: true`면 완성된 답을 SSE 한 덩어리로 보냅니다(토큰 단위 스트리밍 아님). `/chat/completions`도 받습니다. |

응답 헤더 `X-FAR-Provider`에 실제로 답한 제공자 id가 들어갑니다.

## 상태 확인

마지막으로 저장된 사용량과 쿨다운을 출력합니다. 실행 중인 서버는 약 1초 간격으로 저장합니다.

```powershell
npm run status
```

로그는 JSON 줄 형식으로 표준 출력에 씁니다. `FAR_LOG_LEVEL=debug|info|warn|error`로 조절합니다. 로그에는 API 키와 로컬 토큰이 마스킹되고, 번역 원문은 남기지 않습니다. 단 업스트림 오류 본문 앞부분(최대 240자)은 남깁니다.

## 보안·개인정보

- `127.0.0.1`에만 바인딩하고, Bearer 토큰과 Origin(브라우저 확장 또는 Origin 없음)을 검사합니다.
- 번역할 페이지 내용은 그대로 외부 제공자에게 갑니다. 라우터는 요청에 페이지 URL이 없어 사이트를 가릴 수 없습니다. 로그인 페이지나 사내 문서 같은 민감한 사이트는 Immersive Translate의 사이트별 규칙에서 번역을 끄세요.
- 여러 계정으로 같은 제공자의 한도를 늘리는 것은 대부분 약관 위반입니다. 이 라우터는 제공자 사이의 전환만 합니다.
- 키를 `apiKey`로 설정 파일에 직접 넣으면 `%LOCALAPPDATA%` 아래에 평문으로 저장됩니다. 환경변수를 권장합니다.

## 한계

- 실제 제공자 API는 테스트에서 호출하지 않습니다(가짜 업스트림만 사용). 첫 실사용은 짧은 공개 페이지에서 `npm run status`와 로그를 보며 확인하세요.
- 업스트림을 스트리밍으로 받지 않습니다.
- CLI(`npm start`)에는 Windows 로그인 시 자동 시작이 없습니다. 자동 시작은 데스크톱 앱의 **Windows 시작 시 실행**으로 켭니다.
- 데스크톱 앱은 Windows x64 전용입니다.
- 서로 다른 모델이 섞이면 같은 페이지 안에서 번역 문체가 달라질 수 있습니다.

## 개발

```powershell
npm test
```

```powershell
npm install
```

```powershell
npm run typecheck
```

`npm install`은 타입 검사용 `typescript`, `@types/node`만 받습니다. 실행과 테스트에는 필요 없습니다.

데스크톱 앱 소스는 `desktop/`(.NET 10 WinForms + WebView2)에 있습니다. 소스 트리 안에서 `desktop\bin\...`의 exe를 실행하면 상위 폴더의 `src`, `ui`를 그대로 씁니다. 아이콘을 바꾸면 `desktop/make-icon.ps1`로 `app.ico`를 다시 만듭니다.

```powershell
npm run build:desktop
```
