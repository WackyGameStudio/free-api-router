# World Story Studio 연동

World Story Studio의 **커스텀 API** 공급자로 연결합니다. 이 앱의 요청은 번역과 달리 길고(2만 토큰 이상) JSON 한 개를 답으로 받으므로 전용 프로필을 둡니다.

## 1. 프로필 추가

설정 화면 **연동** 탭에서 종류 `World Story Studio`를 고르고 **연동 추가** → **저장**. 프로필 id는 `story`로 만들어지고, 앱은 모델 `story`를 보냅니다.

설정 파일로 할 때:

```json
{
  "version": 2,
  "profiles": [{ "id": "story", "template": "world-story-studio" }]
}
```

이 프로필의 기본값:

| 항목 | 값 |
|---|---|
| 제공자 순서 | 모든 제공자를 긴 문맥에 강한 순서로: Gemini → Cloudflare → OpenRouter → Cohere → 직접 입력 → Groq → Zhipu/Z.ai → NVIDIA. 새 제공자도 자동으로 들어갑니다. **연동** 탭에서 직접 고르면 그 목록만 씁니다. |
| 제공자별 모델 | 이 프로필에서만 바꿀 수 있습니다(비우면 제공자 모델). |
| 시도당 대기 · 요청 전체 상한 | 120초 · 300초 |
| 출력 검사 | 없음 |
| JSON 모드 | 켜짐. 앱이 `response_format`(json_object·json_schema)을 보내면 제공자에는 `{"type":"json_object"}`만 전달합니다(스키마는 제공자마다 지원이 달라 넘기지 않음). 4xx로 거절한 제공자는 같은 요청을 형식 없이 다시 보내고, 라우터를 다시 시작할 때까지 그 제공자·모델에는 JSON 모드를 보내지 않습니다(`json_mode_unsupported` 로그). |

분당 토큰 한도(`tpm`)보다 큰 요청은 그 제공자를 부르지 않고 건너뜁니다. Groq처럼 TPM이 작은 제공자가 뒤에 있는 이유입니다.

## 2. 앱 설정

World Story Studio → AI 공동 창작 설정 → 공급자 **커스텀 API** → API 연결에서 `Free API Router (이 PC)` 프리셋을 누르고 키만 넣습니다.

| 항목 | 값 |
|---|---|
| 커스텀 API 주소 | `http://127.0.0.1:48735/v1` (`…/v1/chat/completions`도 됨) |
| 커스텀 API 키 | `npm run token` 출력값(로컬 토큰) |
| 모델 | `story`. `auto`·제공자 id도 고를 수 있습니다. |
| 초당 최대 요청 | 1 |
| 답변당 최대 새 문단 | 0 (앱 기본, 한 번에 약 3,000자) |

`story` 프로필을 지우면 모델 `story` 요청은 기본 프로필로 처리되고, 로그에 `unknown_model` 경고가 한 번 남습니다. 응답 헤더 `X-FAR-Profile`로 어느 프로필이 처리했는지 볼 수 있습니다.
