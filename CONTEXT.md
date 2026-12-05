# CONTEXT.md — file-manager-mcp (เดิมชื่อ File-manager-VC)

อ่านไฟล์นี้ก่อนเริ่มงานทุกครั้ง (หรือเรียก `repo_brief` ซึ่งจะแสดงไฟล์นี้ให้เอง)
อัปเดตล่าสุด: 2026-12-02 · เซิร์ฟเวอร์ MCP เวอร์ชัน 1.7.0

## repo นี้คืออะไร
มี 2 ส่วนอยู่ใน repo เดียวกัน:

1. **เว็บ/เซิร์ฟเวอร์ตัวเชื่อม "A"** (โค้ดชุดที่คุยกับ GitHub ให้ AI) deploy บน Vercel
   - `api/mcp.js`: MCP server (Streamable HTTP, stateless) เลือกเวอร์ชันและคำแนะนำที่ส่งให้ AI
   - `api/setup.js`, `api/github.js`: หน้าตั้งค่าและ proxy ของเว็บ
   - `index.html`, `app.js`, `github.js`, `style.css`: หน้าเว็บจัดการไฟล์
   - `lib/`: ตัวเครื่องมือทั้งหมด (ดูด้านล่าง)
   - `vercel.json`: `api/*.js` จำกัด 30 วินาที, ไม่มี dependency (ใช้ `zlib`/`fetch`/`crypto` ในตัว Node)
2. **`app/src/main/cpp/`** (ราว 800 ไฟล์, 13.5 MB) โค้ดโปรเจกต์ที่ใช้ตัวเชื่อมนี้ทำงานอยู่ ดูเหมือนเป็นโค้ด native ของแอป (งาน NF / ผลลัพธ์ lifted-C) — *รายละเอียดของงานนี้ยังไม่ได้เขียน ให้เจ้าของ repo เติมในหัวข้อ "งานปัจจุบัน"*

## โครงสร้าง `lib/`
| ไฟล์ | หน้าที่ |
|---|---|
| `gh.js` | GitHub REST client ต่อ 1 token: แคชข้ามคำสั่ง, ETag (304 ไม่นับโควต้า), retry เมื่อโดน rate limit, `download()`, `tarball()`, `tarballUnpacked()` (เก็บ tarball ที่แตกแล้ว 1 ชุดต่อ token+repo+commit ไม่เกิน 64 MB); ทุกการเขียนไฟล์ผ่าน Git Data API = 1 commit ต่อ 1 call |
| `auth.js` | key/token ของ connector, `resolveAccounts` |
| `archive.js` | อ่าน .zip (รวม zip64), .tar, .tar.gz, .gz จาก buffer ด้วย `zlib` ล้วน |
| `tools.js` | เครื่องมือพื้นฐานดั้งเดิม (fallback) |
| `tools_more.js` | `search_code` / `read_file` / `list_files` รุ่นประหยัดโควต้า + `globMatcher` |
| `tools_v2.js` | `search_code` (โหลด repo เป็น tarball ครั้งเดียว, `queries[]` ≤ 8), `repo_brief`, `withQuota` |
| `tools_b.js` | `list_artifacts`, `archive`, `run_workflow`, `rerun_run` |
| `tools_c.js` | `read_file` (ranges/around), `write_files` (base64), `list_commits`, `compare` |
| `tools_git.js` | `restore_file`: กู้ไฟล์/โฟลเดอร์จาก branch, tag หรือ commit อื่นใน repo เดียวกัน ทำที่เซิร์ฟเวอร์ (Git Data API ชี้ไปที่ blob เดิม) เทียบเท่า `git checkout <ref> -- <path>` + commit + push ไม่ผ่านเนื้อไฟล์ทางแชท จึงไม่ติดเพดาน ~4 MB |
| `tools_ext.js` | ประกอบรายการเครื่องมือทั้งหมด + `edit_file` (แทนที่ข้อความ หรือระบุเลขบรรทัด) |
| `slim.js` | ย่อคำอธิบายเครื่องมือใน `tools/list` (ลดบริบทของ AI) + โปรไฟล์ `?tools=core` |
| `agents.js`, `tools_agents.js` | ทีม AI Agent (พอร์ตจาก AI-VC): `agent_list`, `agent_ask`, `agent_run`; เก็บ agent+API key เข้ารหัสไว้ในไฟล์ `agents.enc` บน branch `agents-data` ของ repo เก็บ (`AGENTS_STORE` หรือ repo ที่ deploy); รายละเอียดดู `HANDOFF.txt` |
| `api/agents.js` + การ์ด "AI Agent" ใน `index.html` | เพิ่ม/ลบ Agent ด้วย API key อย่างเดียว (ค่าย/โมเดลเดาให้เอง; หน้าที่และโมเดลต่อครั้งให้ AI ที่ใช้ตัวเชื่อมกำหนด) |

### กฎการประกอบเครื่องมือ (`tools_ext.js`)
- ลำดับความสำคัญเมื่อชื่อซ้ำ: `EXTRA` → `tools_b` → `tools_c` → `tools_v2` → `tools_more` → `tools.js` (ตัวแรกชนะ)
- `tools_b`, `tools_c` และ `slim.js` โหลดใน try/catch: ถ้าไฟล์พัง เครื่องมือเดิมยังทำงาน (ถ้า `slim.js` พัง จะใช้คำอธิบายเดิมและส่งครบทุกเครื่องมือ)
- คำอธิบายของเครื่องมือที่ระบุใน `DESC`/`PROPS` ของ `slim.js` ให้แก้ที่ `slim.js` ไม่ใช่ในไฟล์ของเครื่องมือเอง (`slim.js` ไม่แตะชื่อ, พารามิเตอร์, ชนิด หรือ `run()`)
- หลักการเพิ่มของใหม่: เพิ่มเป็นไฟล์ใหม่แบบเสริม ไม่แก้ของเดิมถ้าไม่จำเป็น ให้ของเดิมเป็น fallback
- บทเรียน 2026-12-02: commit 7059719 เขียน `edit_file` ใน `tools_ext.js` ใหม่ทั้งก้อนและใช้ตัวแปร `REPO`/`WR` ที่ไฟล์นี้ไม่ได้ประกาศ เซิร์ฟเวอร์จึงตอบ 500 (ย้อนกลับด้วย 9a1d139) ถ้าจะเพิ่มเครื่องมือ: เพิ่มไฟล์ใหม่ + `require` ใน try/catch + ใส่ในอาร์เรย์ `OWN` เท่านั้น ห้ามเขียนโค้ดเดิมในไฟล์นี้ใหม่

## เครื่องมือที่ AI ใช้ได้ (ตัวเชื่อม "A")
**เริ่มงานใหม่:** `repo_brief` ครั้งเดียว (CONTEXT.md/AGENTS.md/CLAUDE.md, ส่วนบนของ HANDOFF หรือ README, โครงโฟลเดอร์, build ล่าสุด 3 รอบ)

**หา/อ่าน (ประหยัดที่สุด ใช้ก่อนอ่านทั้งไฟล์)**
- `search_code`: grep ทั้ง repo ด้วย tarball 1 call; `queries[]` หลายคำค้นต่อครั้ง, `glob`, `path`, `context`, `files_only`
- `read_file`: `start_line`/`end_line`, `paths[]` (≤ 10 ไฟล์), `ranges[]` (≤ 20 ช่วง), `around` (อ่านรอบจุดที่เจอ, บรรทัดที่ตรงมี `*`)
- `list_files`: `recursive` + `max_depth`/`glob`/`path` (ต้นไม้ใหญ่จะย่อเป็นโฟลเดอร์อัตโนมัติ)
- `list_commits`, `compare` (`base`/`head` หรือ `commit`, `patch=true` ดู diff)

**แก้/เขียน (1 call = 1 commit = 1 build ให้รวมหลายไฟล์ใน call เดียว)**
- `edit_file`: แก้เฉพาะจุด (`old_str`→`new_str`) หรือระบุบรรทัด (`start_line`/`end_line`/`insert_after_line`, ใส่ `expect` กันเลขเพี้ยน)
- `write_files`: เขียนทั้งไฟล์ (`content` ข้อความ หรือ `base64` ไฟล์ไบนารี; รวมไม่เกิน ~4 MB ต่อ call)
- `restore_file`: `repo`, `path` (ไฟล์หรือโฟลเดอร์), `from_ref` (branch/tag/commit sha) เช่นหา commit ที่ไฟล์ยังดีด้วย `list_commits path=engine.py` แล้วส่ง sha เป็น `from_ref`; `branch` (ปลายทาง, ค่าเริ่มต้น = default), `to_path` (คัดลอกไปที่อื่น), `dry_run` (ดูก่อนไม่ commit); ไม่ commit ถ้าไฟล์เหมือนกันอยู่แล้ว; commit ปกติเท่านั้น ไม่ force push
- `delete_files`, `move_file`, `create_branch`, `create_repo`, `create_release`

**Build / ผลลัพธ์**
- `list_runs`, `get_run_log` (สาเหตุที่ build พังใน call เดียว)
- `run_workflow` (ไม่ใส่ชื่อ = ดูรายการ workflow; ไฟล์ workflow ต้องมี `on: workflow_dispatch`), `rerun_run`
- `list_artifacts` → `archive` (`list` / `read` / `search` ไฟล์ใน artifact, release asset หรือ .zip ใน repo ไม่ต้องดาวน์โหลดเข้าแชท; รองรับ `inner` สำหรับ archive ซ้อน)

## ขนาดรายการเครื่องมือ (ประหยัดบริบทของ AI)
- วัดจริง (v1.6.0): 23 เครื่องมือ 29.8k → 23.8k ตัวอักษร (ลด ~20%); คำแนะนำ (`INSTRUCTIONS`) 1.6k → 0.7k ตัวอักษร
- `?tools=core` ต่อท้าย URL ของตัวเชื่อม (เช่น `...?key=...&tools=core`): ส่งแค่ 18 เครื่องมือ ~20.9k ตัวอักษร (ลด ~30%) ตัดเครื่องมือที่ใช้นานๆ ครั้งออกจากรายการ: `create_repo`, `create_release`, `list_releases`, `list_repos`, `list_branches` (ยังเรียกตามชื่อได้ถ้า AI รู้ชื่อ) ไม่ใส่พารามิเตอร์ = ส่งครบทุกตัว
- เปลี่ยน URL ของตัวเชื่อมหรือแก้เครื่องมือแล้ว ต้องเปิดแชทใหม่

## ข้อจำกัดที่ต้องรู้
- Vercel 30 วินาทีต่อ call: `archive` จำกัด 100 MB / ดาวน์โหลด 20 วินาที; `search_code` ใช้ tarball ถ้า repo เกิน 80 MB หรือช้าเกินจะกลับไปวิธีเดิม (ดึงไฟล์ทีละไฟล์)
- แคชมีผลเฉพาะตอน instance ยังอุ่นอยู่ (cold start แคชหาย); แคช tarball เก็บแค่ commit ล่าสุด 1 ชุด หลังแก้ไฟล์ (commit ใหม่) การค้นหาครั้งแรกจะดาวน์โหลดใหม่
- `search_code` ที่ใช้ tarball ไม่ได้ (repo เกิน 80 MB หรือช้า) จะดึงทีละไฟล์ได้ไม่เกิน `max_files` (ค่าเริ่มต้น 60, ปรับได้ถึง 600) ถ้าเกินจะบอกให้บีบ `path`/`glob`
- ผลลัพธ์ตัดที่ 100,000 ตัวอักษรต่อ call
- ไม่มีเครื่องมือลบ repo, ลบ release/asset โดยตั้งใจ
- `lib/tools_admin.js` (โหลดผ่าน tools_git.js ใน try/catch): `delete_branch` (ไม่ลบ default branch และ agents-data; dry_run), `set_repo_private` (ทำเป็น private เท่านั้น), `merge_branch`, `rename_repo` (เปลี่ยนชื่อ repo ภายใต้เจ้าของเดิม; dry_run; ถ้าเป็น repo ที่ deploy/เก็บ agents ต้องใส่ confirm=true) — rename_repo เพิ่ม 2026-12-05 ทดสอบบน GitHub จริงแล้ว: เปลี่ยน File-manager-VC -> file-manager-mcp สำเร็จ (dry_run + confirm=true)
- เครื่องมือเปลี่ยนแล้ว แชทเก่าไม่เห็น ต้องเปิดแชทใหม่หรือเชื่อมตัวเชื่อมใหม่

## สถานะการทดสอบ (ซื่อตรงตามจริง)
- ชุด A (แคช/ETag/retry, tarball search, `repo_brief`): ทดสอบกับ GitHub จำลองแล้ว และ `search_code` แบบ tarball ผ่านบน server จริงแล้ว
- ทดสอบบน GitHub จริงแล้ว (2026-12-02): `list_commits`, `compare` (แบบ commit และ `base...head`), `read_file` (`paths`/`ranges`/`around`), `search_code` (`queries[]`, tarball กับ 820 ไฟล์), `list_artifacts` และ `list_runs` (ได้ผลว่าง เพราะยังไม่มี run), `edit_file` แบบ `old_str` หลายไฟล์ใน commit เดียว, `write_files` (ข้อความ)
- **ยังไม่เคยเรียกบน GitHub จริง:** `archive` (ยังไม่มี artifact หรือ release asset ให้ลอง), `write_files` base64, `edit_file` ตามเลขบรรทัด, `run_workflow`, `rerun_run`, `compare` ที่ ref มี `/`, `compare` แบบ `patch=true`, การแบ่งหน้าของ `compare`
- แคช tarball (`tarballUnpacked`), `slim.js` และ `?tools=core` ทดสอบกับ GitHub จำลองและเรียก handler ใน Node เท่านั้น ยังไม่ได้ยืนยันว่า instance จริงเก็บแคชข้ามคำสั่ง
- จุดที่เสี่ยงที่สุด: ดาวน์โหลด artifact/release asset ที่ต้องตาม redirect 302 ไปยัง URL เซ็นของ GitHub (คาดว่า `fetch` ไม่ส่ง token ข้ามโฮสต์), รูปแบบ ref ที่มี `/` ใน `compare`, การแบ่งหน้าของ `compare`
- `restore_file` (v1.7.0): ทดสอบกับ GitHub จำลองในหน่วยความจำ (มี blob/tree/commit/ref จริงแบบ git) 26 กรณี ผ่านหมด: ไฟล์ใหญ่ ~100 KB, sha เต็ม/สั้น, branch ที่มี `/`, โฟลเดอร์, `to_path` พร้อมคง mode 755, `dry_run`, ไฟล์เหมือนเดิมไม่ commit, มีคน push แทรกแล้ว retry, กรณี error **ยังไม่เคยเรียกบน GitHub จริง** (ความเสี่ยงที่เหลือ: รูปแบบ ref ที่มี `/` และ annotated tag บน API จริง)
- ถ้าเครื่องมือใดพังบน server จริง ให้แก้แล้วบันทึกไว้ที่นี่

## งานปัจจุบัน
(เจ้าของ repo เติม: เป้าหมายของงาน NF / lifted-C, ไฟล์ที่กำลังแก้, สิ่งที่ค้างอยู่)

## ธรรมเนียมการทำงาน
- เปิดแชทใหม่: เรียก `repo_brief` ก่อน แล้วค้นด้วย `search_code` และอ่านเฉพาะช่วงด้วย `read_file`
- รวมการแก้หลายไฟล์ใน `edit_file`/`write_files` call เดียว (commit เดียว = build เดียว)
- build พัง: เรียก `get_run_log` ครั้งเดียว อย่าอ่าน log ทีละไฟล์
- ดูผลงานของ build: `list_artifacts` แล้ว `archive` อย่าอัปโหลด zip ใหญ่เข้าแชท
