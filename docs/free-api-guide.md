# 무료 API 가이드

Free API Router에 넣을 무료 LLM API를 고르고, 키를 발급받아 설정하는 방법입니다. 내용은 **2026-11-26**에 각 제공자의 공식 문서로 확인했습니다. 공식 문서로 확인하지 못한 값은 `[미확인]`(근거 없음) 또는 `[2차]`(공개 글·커뮤니티 출처)로 표시했습니다.

무료 한도와 모델은 몇 달 단위로 바뀝니다. 이 문서를 쓰는 동안에도 예시 모델 세 개가 사라졌습니다. 설정 화면의 **목록** 버튼과 **작동 테스트**로 실제 동작을 확인하세요.

## 1. 한눈에 보기

요청 1건은 Immersive Translate 기본값(요청당 4문단) 기준 입력 약 700, 출력 약 500 토큰으로 잡았습니다. "하루 처리량"은 이 가정으로 계산한 추정치입니다.

| 순서 | 제공자 | 추천 모델 | 무료 한도 | 하루 처리량 | 카드 | 입력 데이터 학습 |
|---|---|---|---|---|---|---|
| 1 | Groq | `openai/gpt-oss-120b` | 30 RPM, 1K RPD, 8K TPM, 200K TPD | 약 160건 (토큰 한도가 먼저 걸림) | 불필요 | 안 함 |
| 2 | Cloudflare Workers AI | `@cf/google/gemma-4-26b-a4b-it` | 10,000 Neurons/일, 300 RPM | 약 500건 | `[미확인]` | 안 함, 보관도 안 함 |
| 3 | OpenRouter | `google/gemma-4-31b-it:free` | 20 RPM, 50 RPD (누적 10 credits 구매 시 1,000 RPD) | 50건 | 불필요 | 모델마다 다름 (Gemma 4는 학습 안 함, 55일 보관) |
| 4 | Google Gemini | `gemini-3.5-flash-lite` | 15 RPM, 500 RPD `[2차]` | 약 500건 | 불필요 | **함** (사람 검토 포함) |
| 선택 | Z.ai | `glm-4.7-flash` | 무료, 동시 1건 `[2차]`, 수치 비공개 | 알 수 없음 | `[미확인]` | 동의하지 않으면 안 함 |
| 선택 | NVIDIA | `/v1/models`에서 선택 | 최대 40 RPM, 10,000건/일 | 많음 | 불필요 (휴대폰 인증 필요) | **함** |
| 예비 | Cohere | `command-a-translate-08-2025` | 20 RPM, 1,000건/월 | 약 33건 | `[미확인]` | 연구 목적 사용 가능 |

1~4번을 모두 쓰면 하루 약 1,200건, 문단으로는 약 4,800개입니다. 100문단짜리 긴 글로 치면 약 48개입니다. 대략적인 추정이며, reasoning 토큰이 많이 나오면 더 줄어듭니다.

순서를 이렇게 둔 이유:

- **Groq**는 가장 빠르고, 응답 헤더로 남은 한도를 정확히 알려 줍니다.
- **Cloudflare**는 하루 용량이 가장 크고, 입력을 저장하거나 학습에 쓰지 않습니다.
- **Gemini**는 품질은 좋지만 무료 사용분이 학습과 사람 검토에 쓰여서 뒤에 두었습니다. 민감한 페이지를 자주 번역한다면 빼세요.

## 2. 공통: 라우터에 넣는 방법

### 데스크톱 앱에서 (권장)

1. `FreeApiRouter.exe`를 실행하고 **제공자 설정** 탭을 엽니다.
2. 위쪽 선택 상자에서 종류(예: Groq)를 고르고 **제공자 추가**를 누릅니다. 추천 모델이 미리 채워집니다.
3. 카드의 **키 발급 페이지** 링크로 키를 만든 뒤(아래 3장), **API 키** 칸에 붙여 넣습니다.
   - 기본값 **설정 파일에 저장**을 쓰세요. 키는 `%LOCALAPPDATA%\free-api-router\config.json`에 평문으로 저장되고, 화면에는 다시 표시되지 않습니다.
   - **환경변수 사용**을 고르면 `setx`로 저장한 변수를 읽습니다. 이때는 `setx` 후 트레이 우클릭 → **종료**로 앱을 완전히 껐다 켜야 합니다. 앱 안의 "라우터 재시작"만으로는 새 환경변수가 반영되지 않습니다.
4. Cloudflare는 **Cloudflare 계정 ID**도 채웁니다.
5. **한도** 칸은 비워 두면 기본값을 씁니다. 아래 제공자별 "권장 한도"가 있으면 그 값을 넣으세요.
6. **고급 → 요청 본문에 추가 (JSON)**에는 제공자별 "추가 옵션"을 넣습니다.
7. ▲▼ 버튼으로 순서를 정하고 **저장**을 누릅니다. 저장하면 재시작 없이 바로 적용됩니다.
8. 카드의 **테스트** 버튼이나 **작동 테스트** 탭의 **모든 제공자 하나씩 테스트**로 확인합니다. 테스트 1번마다 그 제공자의 사용량이 1건 줄어듭니다.
9. 모델 ID가 맞는지 모르겠으면 저장한 뒤 모델 칸 옆 **목록**을 눌러 제공자가 실제로 주는 모델 목록에서 고르세요.
10. **연동** 탭에서 쓰는 앱의 연동(예: Immersive Translate)을 추가하고 저장한 뒤, 카드에 나온 주소·API Key·모델을 그 앱에 넣습니다([Immersive Translate](integrations/immersive-translate.md), [World Story Studio](integrations/world-story-studio.md)).

### 설정 파일·환경변수로 (CLI)

`config.example.json`을 참고해 `%LOCALAPPDATA%\free-api-router\config.json`의 `providers`를 고칩니다. 키는 환경변수로 넣는 것을 권장합니다.

```powershell
setx GROQ_API_KEY "gsk_..."
```

설정을 바꾼 뒤에는 검사합니다.

```powershell
npm run check
```

## 3. 제공자별 발급과 설정

### 3.1 Groq

- **가입**: https://console.groq.com 에 Google, GitHub, 이메일로 로그인합니다. 무료 플랜은 결제수단이 필요 없습니다. ([billing FAQ](https://console.groq.com/docs/billing-faqs))
- **키 발급**: https://console.groq.com/keys → **Create API Key**. 키는 `gsk_`로 시작하고, 지금 선택된 project에 속합니다.
- **한도**: 조직 단위입니다. 키를 여러 개 만들어도 늘지 않습니다. ([rate limits](https://console.groq.com/docs/rate-limits))

| 모델 | RPM | RPD | TPM | TPD | 비고 |
|---|---|---|---|---|---|
| `openai/gpt-oss-120b` | 30 | 1K | 8K | 200K | 추천. Production 모델 |
| `openai/gpt-oss-20b` | 30 | 1K | 8K | 200K | 더 빠르고 품질은 낮음 |
| `qwen/qwen3.8-27b` | 30 | 1K | 8K | 200K | Preview라 예고 없이 내려갈 수 있음. reasoning 기본 꺼짐 |

- **라우터 설정**: 종류 `Groq`, 모델 `openai/gpt-oss-120b`
  - 권장 한도: 분당 요청 30, 일일 요청 1000, 분당 토큰 8000, 일일 토큰 200000
  - 추가 옵션: `{"reasoning_effort": "low"}`. gpt-oss는 `low`/`medium`/`high`만 받고 `none`은 400 오류가 납니다. ([reasoning](https://console.groq.com/docs/reasoning))
- **주의**: `llama-3.3-70b-versatile`, `llama-3.1-8b-instant`는 2026-08-16에 무료 플랜에서 빠졌습니다. 공식 quickstart 예제에는 아직 남아 있으니 따라 쓰지 마세요. ([deprecations](https://console.groq.com/docs/deprecations))
- **개인정보**: 입력·출력을 학습에 쓰지 않습니다. 장애 대응을 위해 최대 30일 로그를 남길 수 있으며, https://console.groq.com/settings/data-controls 에서 무보관(ZDR)을 켤 수 있습니다. ([your data](https://console.groq.com/docs/your-data))

### 3.2 Cloudflare Workers AI

- **가입**: https://dash.cloudflare.com 에 이메일로 가입합니다. Workers Free plan이 기본입니다. 결제수단 없이 쓸 수 있다는 명시 문구는 찾지 못했습니다 `[미확인]`.
- **키 발급** ([REST API 시작하기](https://developers.cloudflare.com/workers-ai/get-started/rest-api/)):
  1. https://dash.cloudflare.com/?to=/:account/ai/workers-ai 로 이동합니다.
  2. **Use REST API** → **Create a Workers AI API Token** → 내용 확인 → **Create API Token** → **Copy API Token**
  3. 같은 화면의 **Get Account ID**에서 **Account ID**(32자리)를 복사합니다.
  4. 토큰은 **한 번만 표시**됩니다. 새 형식은 `cfut_`(사용자 토큰) 또는 `cfat_`(계정 토큰)으로 시작합니다.
  5. 직접 만들 때는 **My Profile → API Tokens → Create Token**에서 `Workers AI - Read`, `Workers AI - Edit` 권한을 줍니다.
- **한도**: 하루 10,000 Neurons, 매일 00:00 UTC(한국 09:00)에 초기화됩니다. 텍스트 생성은 300 RPM입니다. Free plan은 초과 사용이 불가능해 요금이 나오지 않습니다. ([pricing](https://developers.cloudflare.com/workers-ai/platform/pricing/), [limits](https://developers.cloudflare.com/workers-ai/platform/limits/))

| 모델 | 요청당 Neurons | 하루 요청 수 | 비고 |
|---|---|---|---|
| `@cf/google/gemma-4-26b-a4b-it` | 약 20 | 약 500 | 추천. 공식 권장 대체 모델, 140개 이상 언어 |
| `@cf/zai-org/glm-4.7-flash` | 약 22 | 약 450 | 100개 이상 언어 |
| `@cf/openai/gpt-oss-20b` | 약 26 | 약 380 | reasoning을 끌 수 없음(최저 `low`) |
| `@cf/mistralai/mistral-small-3.1-24b-instruct` | 약 48 | 약 210 | |
| `@cf/openai/gpt-oss-120b` | 약 56 | 약 177 | reasoning을 끌 수 없음 |

- **라우터 설정**: 종류 `Cloudflare Workers AI`, 모델 `@cf/google/gemma-4-26b-a4b-it`, 계정 ID 입력, 한도는 기본값
  - 추가 옵션(선택): `{"chat_template_kwargs": {"enable_thinking": false}}`. Gemma 4와 GLM-4.7-Flash는 thinking이 기본으로 켜져 있어 Neuron을 더 씁니다. OpenAI 호환 주소에서 이 값이 전달되는지는 `[미확인]`입니다. 400 오류가 나면 지우세요.
- **주의**:
  - `@cf/qwen/qwen3-30b-a3b-fp8`는 2026-11-20부터 `410` 오류를 냅니다. `@cf/google/gemma-3-12b-it`도 2026-05-30에 제거됐습니다.
  - Cloudflare는 반년마다 모델을 대량 정리합니다. 라우터는 `410`을 받으면 그 제공자를 꺼 두므로, 상태 탭에 "모델 서비스 종료 (410)"가 보이면 모델을 바꾸세요. ([changelog](https://developers.cloudflare.com/changelog/post/2026-11-05-planned-model-deprecations/))
  - 하루 할당량을 다 쓰면 `429`(code `3036`)가 오고, 라우터는 다음 09:00까지 이 제공자를 쉬게 합니다.
- **개인정보**: "Zero data retention", "No training". ([data usage](https://developers.cloudflare.com/workers-ai/platform/data-usage/))

### 3.3 OpenRouter

- **가입**: https://openrouter.ai 에 로그인합니다. `:free` 모델은 크레딧을 사지 않아도 씁니다.
- **키 발급**: https://openrouter.ai/settings/keys → **Create API Key** → 이름 입력(credit limit은 선택). 키는 `sk-or-v1-`로 시작합니다.
- **한도**: `:free` 모델 전체 합산으로 20 RPM, 50 RPD입니다. 누적 10 credits 이상을 구매한 계정은 1,000 RPD입니다. 초기화는 00:00 UTC(한국 09:00)이고, 계정이나 키를 늘려도 한도는 같습니다. ([limits](https://openrouter.ai/docs/api-reference/limits))
  - 남은 횟수 확인: `GET https://openrouter.ai/api/v1/key` 응답의 `data.free_model_daily_requests`
- **모델** (2026-11-26 무료 목록 기준, 한국어 품질은 `[미확인]`):

| 모델 | 입력 학습 | 비고 |
|---|---|---|
| `google/gemma-4-31b-it:free` | 안 함 (55일 보관) | 추천. 140개 이상 언어 |
| `google/gemma-4-26b-a4b-it:free` | 안 함 (55일 보관) | |
| `baidu/ernie-5.5-flash-preview:free` | 안 함 (보관) | |
| `inclusionai/ling-3.2-flash:free` | 안 함 (보관) | |
| `nvidia/nemotron-3-ultra-550b-a55b:free` | **함** | 아래 개인정보 설정을 켜야 동작 |

- **라우터 설정**: 종류 `OpenRouter`, 모델 `google/gemma-4-31b-it:free`
  - 한도는 기본값(20/50)을 씁니다. 10 credits 이상 샀다면 일일 요청을 1000으로 바꿉니다.
  - 빈 답이 자주 오면 추가 옵션 `{"reasoning": {"effort": "none"}}`을 넣으세요. reasoning이 출력 한도를 먹어 내용이 비는 경우가 있습니다. 일부 모델은 `none`을 거부합니다.
- **주의**:
  - 예전 예시 모델 `z-ai/glm-4.7-flash:free`는 목록에서 사라졌습니다.
  - 무료 모델은 자주 바뀝니다. `openrouter/free`(매번 다른 모델로 보내는 주소)는 번역 문체가 들쭉날쭉해서 권하지 않습니다.
  - 모델 칸에 `:free`가 없는 ID를 넣으면 요금이 나갑니다.
  - 잔액이 음수면 무료 모델도 `402`가 납니다.
- **개인정보**: https://openrouter.ai/settings/privacy 에서 무료 모델용 설정을 따로 정합니다.
  - "학습하는 무료 엔드포인트 허용"을 끄면 학습하는 모델(NVIDIA Nemotron 등)은 쓸 수 없습니다.
  - Gemma 4, ERNIE, Ling은 이 설정을 꺼도 동작합니다.

### 3.4 Google Gemini API

- **가입**: Google 계정, 만 18세 이상. 한국은 지원 국가입니다. ([available regions](https://ai.google.dev/gemini-api/docs/available-regions))
  - 일부 프로젝트는 휴대폰(Android 또는 iOS 16.4 이상)으로 QR 인증을 해야 합니다. 인증 전에는 `403 FREE_TIER_VERIFICATION_REQUIRED`가 납니다. ([verification](https://ai.google.dev/gemini-api/docs/verification))
- **키 발급**: https://aistudio.google.com/apikey 에서 약관에 동의하면 기본 Google Cloud 프로젝트와 키가 자동으로 만들어집니다. ([API key](https://ai.google.dev/gemini-api/docs/api-key))
  - 이미 Google Cloud를 쓰던 계정은 **Dashboard → Projects → Import projects**로 프로젝트를 가져온 뒤 **Create API key**를 누릅니다.
  - 2026-05-28부터 새 키는 `AQ.`로 시작하는 auth key입니다 `[2차]`. 예전 `AIza` 키도 동작합니다.
- **한도**: 프로젝트 단위입니다. 모델별 수치는 공식 문서에서 빠졌고 https://aistudio.google.com/rate-limit 에서만 보입니다. 일일 한도는 미국 태평양 자정, 한국 시간으로 17:00(11~3월) 또는 16:00(3~11월)에 초기화됩니다. ([rate limits](https://ai.google.dev/gemini-api/docs/rate-limits))

| 모델 | RPM / RPD `[2차]` | 비고 |
|---|---|---|
| `gemini-3.5-flash-lite` | 15 / 500 | 추천. 종료일 미정 |
| `gemini-3.1-flash-lite` | 15 / 500 | 2027-05-07 종료 예정 |
| `gemini-3.6-flash` | 5 / 20 | 품질은 높지만 하루 20건 |

- **라우터 설정**: 종류 `Google Gemini`, 모델 `gemini-3.5-flash-lite`
  - 권장 한도: 분당 요청 15, 일일 요청 500. AI Studio 화면의 값이 다르면 그 값으로 바꾸세요.
  - 추가 옵션은 넣지 마세요. 3.x 모델은 thinking을 끌 수 없고 `reasoning_effort: "none"`은 2.5 모델에서만 됩니다. ([OpenAI 호환](https://ai.google.dev/gemini-api/docs/openai))
- **주의**:
  - `gemini-2.5-flash`는 deprecated이며 2026-12-01부터 `gemini-3.5-flash-lite`로 자동 연결됩니다.
  - 2.5 모델은 예전에 쓰던 계정만 접근할 수 있습니다. ([deprecations](https://ai.google.dev/gemini-api/docs/deprecations))
- **개인정보·약관** ([terms](https://ai.google.dev/gemini-api/terms)):
  - 무료 사용분의 입력과 출력은 Google 제품 개선에 쓰이고 사람이 검토할 수 있습니다. 약관에 "민감하거나 개인적인 정보를 보내지 말라"고 적혀 있습니다. 한국은 EEA 예외 대상이 아닙니다.
  - 약관은 이 서비스를 "professional or business purposes, not for consumer use"라고 설명합니다. 개인 번역 용도가 여기에 맞는지는 직접 판단하세요.

### 3.5 Z.ai (선택)

- **키 발급**: https://z.ai/manage-apikey/apikey-list → **Standard API Key**. 코딩 요금제(Coding Plan) 키와는 호환되지 않습니다. 가입 조건은 `[미확인]`입니다.
- **모델**: `glm-4.7-flash`(무료, 200K context)와 `glm-4.5-flash`(무료)가 있습니다. `glm-5.3-flash`는 유료입니다. ([pricing](https://docs.z.ai/guides/overview/pricing))
- **한도**: 수치는 공개하지 않습니다. 무료 Flash는 동시 요청 1건으로 알려져 있습니다 `[2차]`. 초과하면 code `1302`가 옵니다.
- **라우터 설정**: 종류 `Z.ai`, 모델 `glm-4.7-flash`, 추가 옵션 `{"thinking": {"type": "disabled"}}`. GLM-4.7은 thinking이 기본으로 켜져 있습니다. ([thinking mode](https://docs.z.ai/guides/capabilities/thinking-mode)) 동시 요청 수는 기본값 1을 유지하세요.
- **중국 본토판(Zhipu BigModel)**:
  - 종류 `Zhipu BigModel`을 고르고, https://bigmodel.cn/usercenter/proj-mgmt/apikeys 에서 키를 만듭니다.
  - 해외 휴대폰 번호로도 가입할 수 있습니다.
  - 개인정보처리방침상 익명화한 데이터를 학습에 쓸 수 있어 Z.ai보다 우선순위를 낮게 권합니다.
- **개인정보**: Z.ai API 약관은 명시적으로 동의하지 않으면 입력을 서비스 개선에 쓰지 않는다고 적고 있습니다.

### 3.6 NVIDIA (선택)

- **가입·키**: 모델 페이지에서 **Get API Key**를 누르고 이메일을 입력하면 Developer Program에 가입됩니다. 휴대폰 SMS 인증이 필요하며, 한국 번호가 되는지는 `[미확인]`입니다.
  - 키는 https://build.nvidia.com/settings/api-keys 에서 만들고 `nvapi-`로 시작합니다.
- **한도**: 사이트 표기 기준 "Up to 40 rpm", "10,000 requests per day"입니다. 모델과 혼잡도에 따라 더 낮아질 수 있습니다.
- **모델**: 교체가 잦습니다. 저장한 뒤 **목록** 버튼으로 고르세요. 번역 후보는 `mistralai/mistral-large-4-1t-a52b`(160개 이상 언어)입니다.
- **주의**:
  - 체험 약관상 "내부 테스트·평가" 용도입니다 `[2차]`.
  - 모델 페이지에 입력과 출력이 기록되어 NVIDIA AI 모델 개선에 쓰인다고 적혀 있습니다. 민감한 페이지에는 쓰지 마세요.

### 3.7 Cohere (예비, 기본 꺼짐)

- **가입·키**: 가입하면 trial 키가 자동으로 만들어집니다. https://dashboard.cohere.com/api-keys 에서 확인합니다.
- **한도**: chat 20 RPM, 월 1,000건입니다. 하루 평균 약 33건이라 금방 소진됩니다. ([rate limits](https://docs.cohere.com/docs/rate-limits))
- **모델**: `command-a-translate-08-2025`(번역 전용, 한국어·일본어·중국어 포함 23개 언어, 입력·출력 각 8K)
- **약관**: 이용약관 §14에 "personal, family or household purposes"로 쓰지 않는다는 조항이 있고, trial 키는 production·상업 용도가 금지입니다. 개인 페이지 번역은 이 조항과 충돌할 수 있어 예시 설정에서 꺼 두었습니다. ([terms](https://cohere.com/terms-of-use))

## 4. 그 밖의 후보 (종류: 직접 입력)

종류를 **직접 입력 (OpenAI 호환)**으로 고르고 Base URL과 키를 넣으면 쓸 수 있습니다. 모델 ID는 저장한 뒤 **목록**으로 확인하세요.

| 제공자 | Base URL | 무료 범위 | 권장 한도 | 판단 |
|---|---|---|---|---|
| SambaNova | `https://api.sambanova.ai/v1` | 결제수단 미등록 시 모델별 20 RPM, 20 RPD, 200K TPD | 분당 20, 일일 20 | 하루 20건이라 마지막 예비용 |
| LLM7.io | `https://api.llm7.io/v1` | 24시간 100,000 토큰, 분당 60, 시간당 250. 예고 없이 줄 수 있음 | 분당 60, 일일 토큰 100000 | 소량 예비용. 실제 처리 제공자를 공개하지 않고 응답을 최대 5분 캐시 |
| Vercel AI Gateway | `https://ai-gateway.vercel.sh/v1` | 매월 $5 크레딧, 무료 대상 모델만 | 확인 후 설정 | 유력. 크레딧을 사면 무료 크레딧이 사라짐. 카드 요건 `[미확인]` |

키 발급 위치는 SambaNova https://cloud.sambanova.ai/apis, LLM7 https://dash.llm7.io 입니다.

## 5. 쓰지 않는 것

| 제공자 | 이유 |
|---|---|
| Mistral | 무료 모드에서는 API를 쓸 수 없음 |
| GitHub Models | 2026-07-30 서비스 종료 |
| Cerebras | $5 체험 크레딧, 30일 후 만료, 결제수단 필요 |
| Hugging Face Inference Providers | 무료 사용자 월 크레딧 없음 |
| Ollama Cloud, Chutes, Together AI | 무료 등급 없음 |
| Kluster.ai | 2026-06-09 서비스 종료 `[2차]` |
| Alibaba Model Studio, Scaleway | 일회성 체험. Alibaba는 소진 후 자동 과금이 기본 |
| SiliconFlow, ModelScope | 중국 실명인증 필요. 한국인은 사실상 어렵거나 `[미확인]` |

## 6. 상태 탭에 뜨는 사유와 조치

| 표시 | 뜻 | 조치 |
|---|---|---|
| API 키 없음 | 키를 넣지 않았거나 환경변수를 못 읽음 | 키 입력 후 저장. 환경변수 방식이면 앱을 완전히 껐다 켜기 |
| API 키 거부 (401) | 키 오타, 삭제된 키 | 키를 다시 붙여 넣고 저장 |
| 접근 거부 (403) | Cloudflare 토큰 권한 부족, Gemini 휴대폰 인증 필요, 유료 전용 모델 | 원인 해결 후 저장(저장하면 다시 켜짐) |
| 모델 또는 주소 없음 (404) | 모델 ID 오타, Cloudflare 계정 ID 오류 | **목록**으로 모델 ID 확인, 계정 ID 확인 |
| 모델 서비스 종료 (410) | 제공자가 모델을 내림 | 다른 모델로 바꾸고 저장 |
| 일일 한도 소진 / 월 한도 소진 | 무료 한도를 다 씀 | 초기화 시각까지 자동 대기. UTC 기준은 한국 09:00, Gemini는 16:00~17:00 |
| 분당 한도 초과 | 순간 요청이 많음 | 자동으로 잠시 쉼. 자주 뜨면 확장의 초당 요청 수를 2 이하로 |
| 크레딧 부족 (402) | OpenRouter 잔액이 음수 | 잔액 정리 |
| 문단 형식 불일치 | 모델이 문단 구분 표시를 빠뜨림 | 다른 모델로 바꾸거나 확장의 요청당 문단 수를 줄이기 |

쿨다운을 바로 풀고 싶으면 상태 탭의 **쿨다운 해제**를 누릅니다. 원인이 남아 있으면 다시 걸립니다.

## 7. 지켜야 할 것

- **제공자당 계정은 하나만 쓰세요.** 같은 제공자에 계정이나 키를 여러 개 만들어 한도를 늘리는 것은 대부분 약관 위반입니다. Groq, Gemini, OpenRouter는 한도를 조직·프로젝트·계정 단위로 묶어 효과도 없습니다.
- **민감한 페이지는 번역하지 마세요.** 라우터는 어떤 사이트의 내용인지 모릅니다. 로그인 화면, 메일, 사내 문서는 Immersive Translate의 사이트별 규칙에서 번역을 끄세요. Gemini, NVIDIA, 일부 OpenRouter 모델은 입력을 학습에 씁니다.
- **약관 확인**: Gemini("not for consumer use"), Cohere(개인 용도 금지), NVIDIA(평가 용도)는 개인 번역 용도와 맞지 않을 수 있습니다. 쓸지는 직접 판단하세요.
