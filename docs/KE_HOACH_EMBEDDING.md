# Kế hoạch chuyển embedding của Hindsight sang chạy trên máy

Ngày lập: 23/12/2026. Trạng thái: **đã triển khai ngày 23/12/2026 với `qwen3-embedding:0.6b`** (người dùng chọn). Mục 1–5 giữ lại làm căn cứ lựa chọn.

## Kết quả triển khai

| Phép đo | Kết quả |
|---|---|
| Tìm trực tiếp bằng vector, 72 câu hỏi trên 1.331 ký ức | Đúng ở vị trí đầu 81%, trong 10 kết quả đầu 99%, MRR 0,88 |
| Recall qua Hindsight, 36 câu, giới hạn 1.500 token | Trả đúng ký ức gốc 86%, không lỗi, p50 0,32 giây, p95 2,1 giây |
| Tốc độ tạo vector | Khoảng 8 ký ức/giây trên CPU |
| RAM của service `embedding` | Khoảng 0,9 GB |
| Tạo lại vector | 2.356/2.356 ký ức, từ 1.536 xuống 1.024 chiều |

- Câu hỏi do LLM viết từ chính ký ức, nên con số lạc quan hơn thực tế. Chưa có số đo của Gemini để so sánh.
- Đầu vào bị cắt ở 768 token (`OLLAMA_CONTEXT_LENGTH`). Hindsight cũng tự cắt câu truy vấn ở 500 token.
- Bản sao lưu trước khi chuyển: `backup/db/hindsight-truoc-embedding-20261223.dump`.
- Chỉ đo `qwen3-embedding:0.6b`; các ứng viên khác ở mục 4 chưa được đo.

## 1. Vì sao phải chuyển

- Embedding đang dùng Gemini free tier, giới hạn 1.000 request/ngày. Ngày 23/12 hạn mức cạn lúc khoảng 11h: recall trả lỗi 500 và Hindsight có lần không khởi động được.
- SubQ (LLM hiện tại) không có API embedding. Gói OpenCode Go đã hết hạn.
- 94 lượt lưu ký ức bị lỗi đang chờ embedding ổn định mới chạy lại được.

## 2. Yêu cầu

| Yêu cầu | Mức |
|---|---|
| Số chiều vector | Tối đa 2.000 (giới hạn chỉ mục HNSW của pgvector). Hiện là 1.536 |
| Ngôn ngữ | Tiếng Việt lẫn tên code tiếng Anh |
| Độ dài đầu vào | Từ 8.000 token, vì ADE dùng cả mục tiêu job làm câu truy vấn |
| Phần cứng | Chỉ CPU (i5-12400, AVX2 và AVX-VNNI), RAM thêm không quá 4 GB |
| Giao tiếp | TEI hoặc API embeddings chuẩn OpenAI |
| Khối lượng | 2.356 ký ức, trung bình 166 ký tự |

## 3. Đánh giá BitNet Embeddings

Nguồn: [hướng dẫn I2_S](https://github.com/microsoft/BitNet/blob/main/docs/bitnet-embeddings-i2s-guide.md).

**Kết luận: chưa dùng làm model chính. Chỉ đưa vào vòng đo như một phương án thử.**

Điểm tốt:
- Đạt yêu cầu trên giấy: bản 0.6B có 1.024 chiều, 32.768 token, hỗ trợ tiếng Việt, giấy phép MIT.
- File sẵn có chỉ 428 MB. Microsoft công bố nhanh hơn bản F16 từ 1,42 đến 2,28 lần trên CPU Xeon.
- Nhánh llama.cpp đi kèm có endpoint `/v1/embeddings`, nên Hindsight nối được.

Vấn đề:
1. **File GGUF phát hành khai sai cách gộp vector** ([#640](https://github.com/microsoft/BitNet/issues/640), còn mở). File ghi MEAN, tài liệu yêu cầu last-token. Người báo lỗi đo được tỉ lệ đúng ở vị trí đầu của bản 0.6B là 0,17–0,35 khi để mặc định, và 0,39–0,48 khi ép `--pooling last`.
2. **Có báo cáo vector giống hệt nhau với mọi văn bản dài hơn khoảng 35 token** ([#700](https://github.com/microsoft/BitNet/issues/700), còn mở, chưa có phản hồi). Lỗi báo trên macOS Intel, chưa rõ Linux có bị không. Ước tính 46–65% ký ức của ta dài hơn 32 token, nên nếu bị thì recall hỏng nặng. Đây là lỗi tính toán, không phải giới hạn cấu hình: người báo lỗi đã đặt `-c 512` mà vẫn bị. Chuyển sang gộp MEAN thì hết trùng vector nhưng chỉ đúng 2/12 câu, trong khi Qwen3-Embedding-0.6B đúng 12/12 trên cùng bộ thử.
3. **Phụ thuộc bản llama.cpp riêng** của một cá nhân (`isHuangXin/llama.cpp`), nhánh này có commit cuối ngày 15/07/2026. Theo hướng dẫn, kiến trúc này không có trong llama.cpp chuẩn, nên không trông vào Ollama hay TEI được; phải tự build và tự bảo trì image.
4. **Số liệu trong hướng dẫn không khớp.** Trung bình 0.6B ghi 0,7188 / 0,7212 / 0,7180, tính lại từ chính các dòng của bảng là 0,7026 / 0,7056 / 0,6998. Bản 270M ghi 0,7998, tính lại là 0,6548.
5. Model card khuyến cáo không dùng cho ứng dụng thực tế nếu chưa kiểm thử thêm.

Lợi thế tốc độ không đáng kể với ta: toàn bộ ký ức ước tính khoảng 130.000 token và chỉ phải tạo lại một lần, còn mỗi câu truy vấn thường chỉ vài chục token.

## 4. Ứng viên đưa vào vòng đo

| Model | Chạy bằng | Chiều | Token | Tải về | Vai trò |
|---|---|---|---|---|---|
| `bge-m3` | Ollama hoặc TEI | 1.024 | 8K | 1,2 GB (Ollama) | **Mặc định**: không cần tiền tố, dễ vận hành |
| `microsoft/harrier-oss-v1-0.6b` | TEI (cần xác nhận khi thử) | 1.024 | 32K | 1,2 GB | Bản không nén cùng họ với BitNet, điểm MTEB v2 công bố 69,0 so với 67,49 |
| `embeddinggemma-2:270m` | Ollama | 768 | 8K | 0,4 GB | Nhẹ, mới ra 2 tháng |
| `bitnet-embedding-0.6b` | llama.cpp nhánh riêng | 1.024 | 32K | 0,4 GB | Thử nghiệm, chỉ đo khi đạt mục 5.1 |

## 5. Vòng đo

Dữ liệu: 72 câu hỏi tiếng Việt sinh từ ký ức thật của `tci-pe` và `tci-clm`, nằm ở `.artifacts/embbench/` (không lên git). Đo trong container tạm, giới hạn 8 CPU và 8 GB RAM, không đụng vào Hindsight.

### 5.1. Điều kiện loại ngay
- Hai văn bản khác nội dung, mỗi văn bản trên 35 token, cho cosine từ 0,99 trở lên.
- Cùng một đầu vào cho kết quả khác nhau giữa các lần gọi.
- Riêng BitNet: phải ép `--pooling last` và ghim đúng commit `390c307`.

### 5.2. Tiêu chí chọn
| Tiêu chí | Ngưỡng |
|---|---|
| Đúng trong 10 kết quả đầu, và MRR | Cao nhất |
| Thời gian một câu truy vấn, p95 | Dưới 500 ms |
| RAM khi chạy | Dưới 4 GB |

72 câu là mẫu nhỏ: chênh dưới khoảng 10 điểm phần trăm thì coi như ngang nhau, khi đó chọn model dễ vận hành hơn (ưu tiên `bge-m3`). BitNet chỉ được chọn khi hơn rõ rệt, để bù chi phí tự bảo trì.

## 6. Triển khai model thắng

1. **Sao lưu** database vào `backup/db/`, kiểm tra đọc lại được.
2. **Thêm service `embedding`** vào `docker-compose.yaml`: chỉ trong mạng `ai-net`, không mở cổng ra host, ghim phiên bản image, có healthcheck, lưu model trong volume. Sửa chú thích "KHÔNG tải gì từ Hugging Face" cho đúng thực tế.
3. **Tạo lại vector** bằng `hindsight-admin reembed` với cấu hình embedding mới, chạy trong container tạm. Hindsight cũ vẫn chạy; lệnh tiếp tục được nếu bị ngắt.
4. **Chuyển Hindsight** sang cấu hình mới, khởi động lại, rồi chạy `reembed --finish`. Giữa bước 3 và 4, thao tác ghi bị hoãn hoặc trả 503, nên làm liền nhau và chọn lúc ít job ADE chạy.
5. **Kiểm tra**: đủ 2.356 ký ức có vector, recall ở cả 3 bank, `reflect` chạy trọn vẹn, Hindsight khởi động lại được khi không có mạng tới Google.
6. **Commit và push** sau khi quét secret.

## 7. Sau khi ổn định

- **MEM-3**: thử lại 1 lượt lưu lỗi trước để kiểm tra ngày của ký ức có bị ghi thành hôm nay không, rồi mới chạy 93 lượt còn lại. Sau đó chuyển 59 tài liệu trong bank `memory` về đúng dự án.
- **MEM-4**: bật tự nạp trí nhớ, thử trên TCI_CLM trước.

## 8. Quay lại khi hỏng

- **Trước khi hoán đổi vector (đang ở bước 3):** dừng lệnh; Hindsight vẫn dùng vector cũ, chỉ chậm hơn vì chưa có chỉ mục.
- **Sau khi hoán đổi:** hoàn tác commit cấu hình và khôi phục bản sao lưu ở bước 1. Ký ức ghi sau thời điểm sao lưu sẽ mất, nên chỉ chạy MEM-3 khi bước 5 đã đạt.
