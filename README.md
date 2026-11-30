# 피클 합동 비서실

도형님 · 비글 · 피구 · 키루루가 실시간으로 함께 쓰는 업무 현황판입니다.
개인정보는 저장하지 않으며, 비밀번호 인증 후 접속할 수 있습니다.

## 탭

- 💬 공유 메모 · 🖼️ 이미지 · 📝 초안·파일 · 📋 설문 현황 · ✍️ 블로그 보드 · 📡 운영 채널 · 🤖 AI 연동

## Firebase REST 엔드포인트

기본 경로: `{DATABASE_URL}/office/{roomKey}` (roomKey는 접속 비밀번호의 SHA-256 앞 32자리)

| 탭 | 경로 | 비고 |
| --- | --- | --- |
| 공유 메모 | `memos.json` | `author`·`tag`·`text`·`done` |
| 설문 현황 | `surveys.json` | `title`·`status`·`url` 등 |
| 블로그 보드 | `blogs.json` | `platform`·`status`·`url` 등 |
| 이미지 | `images.json` | `dataUrl` base64 |
| 초안·파일 | `drafts.json` | `content` 원문 또는 `dataUrl` |
| **운영 채널** | **`channels.json`** | `platform`·`name`·`url`·`status`(운영중/준비중/휴면/중단)·`memo` |

예시: `GET {DATABASE_URL}/office/{roomKey}/channels.json`
`POST`도 같은 경로로 보내면 채널 탭에 실시간으로 추가됩니다.
`channels.json`이 비어 있으면 페이지가 기본 채널 5개를 1회 채워 넣습니다(`meta/channelsSeeded` 표시 후 재시딩 없음).

※ 경로에 접속 키가 포함되므로 외부 공개 채널에 그대로 붙여넣지 마세요.
