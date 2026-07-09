# Auto Subtitle Video

App tạo subtitle tự động cho video. Kiến trúc gồm:

- `frontend`: React/Vite, upload video theo chunk và phát HLS bằng `hls.js`.
- `backend`: NestJS, nhận upload, tạo HLS/audio bằng `ffmpeg`, lưu job vào JSON.
- `subtitle-service`: FastAPI, dùng `faster-whisper` để nhận diện/dịch subtitle và `deep-translator` để dịch VTT.

## Yêu cầu

- Node.js và npm
- Python 3.10+
- `ffmpeg` có trong `PATH`

## Chạy local

Chạy subtitle service:

```powershell
cd subtitle-service
python -m venv venv
.\venv\Scripts\activate
pip install -r requirements.txt
uvicorn main:app --host 0.0.0.0 --port 8000
```

Chạy backend:

```powershell
cd backend
npm install
npm run start:dev
```

Chạy frontend:

```powershell
cd frontend
npm install
npm run dev
```

## Biến môi trường

Mỗi service có sẵn file `.env` để chạy local và `.env.example` để làm mẫu. Khi cần đổi cấu hình, sửa trực tiếp:

- `backend/.env`
- `frontend/.env`
- `subtitle-service/.env`

Backend:

- `PORT`: port backend, mặc định `3000`.
- `FRONTEND_ORIGIN`: danh sách origin được CORS cho phép, mặc định `http://localhost:5173`.
- `PUBLIC_BACKEND_URL`: URL public để trả về HLS/subtitle/job URL, mặc định `http://localhost:3000`.
- `SUBTITLE_SERVICE_URL`: URL FastAPI subtitle service, mặc định `http://localhost:8000`.
- `SUBTITLE_SPEED_MODE`: chế độ subtitle, mặc định `fast_cpu`.
- `STORAGE_DIR`: nơi lưu video/HLS/subtitle, mặc định `../storage`.
- `TEMP_UPLOAD_DIR`: nơi lưu chunk/temp upload, mặc định `../temp-uploads`.
- `DATA_DIR`: nơi lưu `jobs.json`, mặc định `../data`.
- `RETENTION_DAYS`: TTL cleanup dữ liệu, mặc định `7`.

Frontend:

- `VITE_API_BASE_URL`: URL backend API, mặc định `http://localhost:3000`.

Subtitle service:

- `WHISPER_MODEL`: model faster-whisper, mặc định `base` cho máy CPU local.
- `WHISPER_COMPUTE_TYPE`: mặc định `int8`.
- `WHISPER_CPU_THREADS`: mặc định `4`.
- `WHISPER_WORKERS`: mặc định `1`.
- `TRANSLATE_RETRIES`: số lần retry dịch từng dòng, mặc định `2`.
- `TRANSLATE_TIMEOUT_SECONDS`: timeout dịch từng dòng, mặc định `15`.

## Tối ưu local CPU

Mặc định backend dùng:

```powershell
SUBTITLE_SPEED_MODE=fast_cpu
```

Ở chế độ này, backend chỉ gọi Whisper một lần để transcribe subtitle gốc, sau đó dịch VTT sang English, Tiếng Việt và 中文 bằng translator. Nếu muốn chất lượng English tốt hơn nhưng chậm hơn, dùng:

```powershell
SUBTITLE_SPEED_MODE=quality
```

Với máy CPU yếu hoặc video dài, nên dùng:

```powershell
WHISPER_MODEL=base
WHISPER_COMPUTE_TYPE=int8
WHISPER_CPU_THREADS=4
```

Nếu muốn chính xác hơn và chấp nhận chậm hơn, đổi `WHISPER_MODEL=small`.

## Ghi chú vận hành

- Job được lưu ở `data/jobs.json`, nên backend restart vẫn đọc lại được kết quả job đã hoàn tất.
- Cleanup chạy khi backend start và định kỳ mỗi 6 giờ.
- Cleanup không xóa job đang `pending` hoặc `processing_*`.
- Các thư mục runtime đã được ignore khỏi Git.
