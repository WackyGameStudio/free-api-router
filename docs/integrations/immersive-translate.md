# Immersive Translate 연동

정식 Immersive Translate 확장(1.35.4 기준)의 **Custom AI** 서비스에 연결합니다. 확장은 수정하지 않습니다.

## 1. 프로필 추가

설정 화면 **연동** 탭에서 종류 `Immersive Translate`를 고르고 **연동 추가** → **저장**. 기본 프로필이 아직 없으면 이 프로필이 기본으로 지정되므로, 확장은 모델 `auto`로 이 프로필을 씁니다(**연동** 탭 위쪽의 기본 프로필에서 바꿀 수 있음).

설정 파일로 할 때:

```json
{
  "version": 2,
  "defaultProfile": "immersive-translate",
  "profiles": [{ "id": "immersive-translate", "template": "immersive-translate" }]
}
```

이 프로필이 하는 일:

| 항목 | 값 |
|---|---|
| 제공자 순서 | 제공자 설정 순서 그대로(`providers`로 바꿀 수 있음) |
| 출력 검사 | `translation-batch`: `[[pN]]` 마커나 `%%` 구분자가 빠진 답은 다른 제공자로 다시 보냅니다. 전부 어긋나면 첫 답을 `X-FAR-Warning` 헤더와 함께 돌려주고 확장 자체 복구에 맡깁니다. |
| JSON 모드 | 꺼짐(확장이 JSON을 요청하지 않음) |
| 요청 전체 상한 | 일반 설정의 `requestDeadlineMs`(기본 95초). 확장의 AI 요청 타임아웃(101초)보다 짧게 둡니다. |
| 브라우저 확장 Origin | 이 프로필이 있는 동안만 `chrome-extension://…`, `moz-extension://…`를 받습니다. |

## 2. 확장 설정

| 항목 | 값 |
|---|---|
| 번역 서비스 | **Custom AI** (또는 OpenAI 사용자 지정) |
| API URL | `http://127.0.0.1:48735/v1/chat/completions` |
| API Key | `npm run token` 출력값(로컬 토큰) |
| 모델 | 사용자 정의 모델 `auto` 추가 후 선택. 기본 프로필이 아니면 프로필 id(`immersive-translate`). 제공자 id(예: `groq`)를 넣으면 그 제공자만 씁니다(테스트용). |
| 요청당 문단 수 | 기본 4 유지. 늘리면 하루 요청 수는 줄지만 누락·정렬 오류가 늘어납니다. |
| 초당 요청 수 | 2~3. 너무 높으면 분당 한도에 빨리 닿습니다. |

포트 `11434`, `1234`는 쓰지 마세요. 확장의 DNR 규칙이 이 포트로 가는 요청의 Origin 헤더를 덮어써서 라우터가 거부합니다. 이 프로필이 있으면 `npm run check`가 경고합니다.

## 3. 개인정보

번역할 페이지 내용은 그대로 외부 제공자에게 갑니다. 라우터는 요청에 페이지 URL이 없어 사이트를 가릴 수 없습니다. 로그인 페이지나 사내 문서 같은 민감한 사이트는 Immersive Translate의 사이트별 규칙에서 번역을 끄세요. Gemini, NVIDIA, 일부 OpenRouter 모델은 무료 사용분의 입력을 학습에 씁니다([무료 API 가이드](../free-api-guide.md)).
