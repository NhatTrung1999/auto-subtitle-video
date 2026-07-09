from concurrent.futures import ThreadPoolExecutor, TimeoutError
from fastapi import FastAPI, UploadFile, File, Form
from fastapi.staticfiles import StaticFiles
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel
from deep_translator import GoogleTranslator
import os
import shutil
import subprocess
import time
import uuid
from faster_whisper import WhisperModel


def load_env_files():
    shell_env_keys = set(os.environ.keys())
    load_env_file(os.path.join(os.getcwd(), "..", ".env"), shell_env_keys)
    load_env_file(os.path.join(os.getcwd(), ".env"), shell_env_keys)


def load_env_file(file_path: str, shell_env_keys: set[str]):
    if not os.path.exists(file_path):
        return

    with open(file_path, "r", encoding="utf-8") as env_file:
        for line in env_file:
            stripped_line = line.strip()

            if not stripped_line or stripped_line.startswith("#"):
                continue

            if "=" not in stripped_line:
                continue

            key, value = stripped_line.split("=", 1)
            key = key.strip()
            value = parse_env_value(value.strip())

            if key and key not in shell_env_keys:
                os.environ[key] = value


def parse_env_value(value: str):
    if (
        (value.startswith('"') and value.endswith('"'))
        or (value.startswith("'") and value.endswith("'"))
    ):
        return value[1:-1]

    return value


load_env_files()

app = FastAPI()

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

UPLOAD_DIR = "uploads"
AUDIO_DIR = "audios"
SUBTITLE_DIR = "subtitles"
WHISPER_MODEL = os.getenv("WHISPER_MODEL", "base")
WHISPER_COMPUTE_TYPE = os.getenv("WHISPER_COMPUTE_TYPE", "int8")
WHISPER_CPU_THREADS = int(os.getenv("WHISPER_CPU_THREADS", "4"))
WHISPER_WORKERS = int(os.getenv("WHISPER_WORKERS", "1"))
TRANSLATE_RETRIES = int(os.getenv("TRANSLATE_RETRIES", "2"))
TRANSLATE_TIMEOUT_SECONDS = int(os.getenv("TRANSLATE_TIMEOUT_SECONDS", "15"))

os.makedirs(UPLOAD_DIR, exist_ok=True)
os.makedirs(AUDIO_DIR, exist_ok=True)
os.makedirs(SUBTITLE_DIR, exist_ok=True)

app.mount("/subtitles", StaticFiles(directory=SUBTITLE_DIR), name="subtitles")

model = WhisperModel(
    WHISPER_MODEL,
    device="cpu",
    compute_type=WHISPER_COMPUTE_TYPE,
    cpu_threads=WHISPER_CPU_THREADS,
    num_workers=WHISPER_WORKERS,
)


@app.get("/")
def home():
    return {"message": "Subtitle service is running"}


def extract_audio_from_video(video_path: str, audio_path: str):
    command = [
        "ffmpeg",
        "-y",
        "-i",
        video_path,
        "-vn",
        "-acodec",
        "libmp3lame",
        audio_path,
    ]

    subprocess.run(command, check=True)


def seconds_to_vtt_time(seconds: float):
    hours = int(seconds // 3600)
    minutes = int((seconds % 3600) // 60)
    secs = seconds % 60

    return f"{hours:02}:{minutes:02}:{secs:06.3f}"


def ensure_trailing_newline(value: str):
    return value if value.endswith("\n") else f"{value}\n"


def generate_vtt(segments):
    vtt = "WEBVTT\n\n"

    for index, segment in enumerate(segments, start=1):
        start = seconds_to_vtt_time(segment.start)
        end = seconds_to_vtt_time(segment.end)
        text = segment.text.strip()

        if not text:
            continue

        vtt += f"{index}\n"
        vtt += f"{start} --> {end}\n"
        vtt += f"{text}\n\n"

    return ensure_trailing_newline(vtt)


@app.post("/generate-subtitle")
async def generate_subtitle(
    video: UploadFile = File(...),
    mode: str = Form("transcribe"),
):
    file_id = str(uuid.uuid4())

    original_filename = video.filename
    file_extension = os.path.splitext(original_filename)[1] or ".mp4"

    saved_video_filename = f"{file_id}{file_extension}"
    saved_video_path = os.path.join(UPLOAD_DIR, saved_video_filename)

    audio_filename = f"{file_id}.mp3"
    audio_path = os.path.join(AUDIO_DIR, audio_filename)

    subtitle_filename = f"{file_id}.vtt"
    subtitle_path = os.path.join(SUBTITLE_DIR, subtitle_filename)

    with open(saved_video_path, "wb") as buffer:
        shutil.copyfileobj(video.file, buffer)

    extract_audio_from_video(saved_video_path, audio_path)

    task = "translate" if mode == "translate_en" else "transcribe"

    segments, info = model.transcribe(
        audio_path,
        task=task,
        beam_size=1,
        vad_filter=True,
    )

    subtitle_language = "en" if task == "translate" else info.language

    segments = list(segments)
    vtt_content = generate_vtt(segments)

    with open(subtitle_path, "w", encoding="utf-8") as f:
        f.write(vtt_content)

    return {
        "message": "Generate subtitle successfully",
        "originalFilename": original_filename,
        "savedVideoPath": saved_video_path,
        "audioPath": audio_path,
        "subtitleFilename": subtitle_filename,
        "subtitleUrl": f"/subtitles/{subtitle_filename}",
        "subtitleContent": vtt_content,
        "sourceLanguage": info.language,
        "subtitleLanguage": subtitle_language,
        "languageProbability": info.language_probability,
        "duration": info.duration,
        "mode": mode,
    }


@app.post("/generate-subtitle-from-audio")
async def generate_subtitle_from_audio(
    audio: UploadFile = File(...),
    mode: str = Form("transcribe"),
):
    file_id = str(uuid.uuid4())

    original_filename = audio.filename
    file_extension = os.path.splitext(original_filename)[1] or ".mp3"

    audio_filename = f"{file_id}{file_extension}"
    audio_path = os.path.join(AUDIO_DIR, audio_filename)

    subtitle_filename = f"{file_id}.vtt"
    subtitle_path = os.path.join(SUBTITLE_DIR, subtitle_filename)

    with open(audio_path, "wb") as buffer:
        shutil.copyfileobj(audio.file, buffer)

    task = "translate" if mode == "translate_en" else "transcribe"

    segments, info = model.transcribe(
        audio_path,
        task=task,
        beam_size=1,
        vad_filter=True,
    )

    subtitle_language = "en" if task == "translate" else info.language

    print("Generate subtitle from audio")
    print("Mode:", mode)
    print("Task:", task)
    print("Detected source language:", info.language)
    print("Subtitle language:", subtitle_language)
    print("Language probability:", info.language_probability)

    segments = list(segments)
    vtt_content = generate_vtt(segments)

    with open(subtitle_path, "w", encoding="utf-8") as f:
        f.write(vtt_content)

    return {
        "message": "Generate subtitle from audio successfully",
        "originalFilename": original_filename,
        "audioPath": audio_path,
        "subtitleFilename": subtitle_filename,
        "subtitleUrl": f"/subtitles/{subtitle_filename}",
        "subtitleContent": vtt_content,
        "sourceLanguage": info.language,
        "subtitleLanguage": subtitle_language,
        "languageProbability": info.language_probability,
        "duration": info.duration,
        "mode": mode,
    }


class TranslateVttRequest(BaseModel):
    vttContent: str
    sourceLanguage: str = "en"
    targetLanguage: str = "vi"


def get_google_translator(source_language: str, target_language: str):
    source_candidates = get_language_candidates(source_language, is_source=True)
    target_candidates = get_language_candidates(target_language, is_source=False)

    last_error = None

    for source in source_candidates:
        for target in target_candidates:
            try:
                return GoogleTranslator(
                    source=source,
                    target=target,
                )
            except Exception as error:
                last_error = error

    raise last_error


def get_language_candidates(language: str, is_source: bool):
    clean_language = (language or "auto").strip()
    normalized_language = clean_language.lower()

    if is_source and normalized_language in ["auto", "unknown"]:
        return ["auto"]

    if normalized_language in ["vi", "vietnamese"]:
        return ["vi", "vietnamese"]

    if normalized_language in ["en", "english"]:
        return ["en", "english"]

    if normalized_language in ["zh", "zh-cn", "zh_cn", "chinese"]:
        return ["zh-CN", "chinese (simplified)", "chinese"]

    return [clean_language]


def translate_with_timeout(translator, clean_line: str):
    executor = ThreadPoolExecutor(max_workers=1)
    future = executor.submit(translator.translate, clean_line)

    try:
        return future.result(timeout=TRANSLATE_TIMEOUT_SECONDS)
    finally:
        executor.shutdown(wait=False, cancel_futures=True)


def translate_line_with_retry(
    translator,
    clean_line: str,
    target_language: str,
):
    last_error = None

    for attempt in range(1, TRANSLATE_RETRIES + 1):
        try:
            return translate_with_timeout(translator, clean_line)
        except TimeoutError as error:
            last_error = error
            print(
                f"Translate line timed out for target={target_language}, "
                f"attempt={attempt}: {clean_line}"
            )
        except Exception as error:
            last_error = error
            print(
                f"Translate line failed for target={target_language}, "
                f"attempt={attempt}: {clean_line} {error}"
            )

        if attempt < TRANSLATE_RETRIES:
            time.sleep(0.5 * attempt)

    raise last_error


def translate_vtt_text(
    vtt_content: str,
    source_language: str,
    target_language: str,
):
    lines = vtt_content.splitlines()
    translated_lines = []

    translator = get_google_translator(source_language, target_language)

    for line in lines:
        clean_line = line.strip()

        if clean_line == "WEBVTT":
            translated_lines.append(line)
            continue

        if clean_line == "":
            translated_lines.append(line)
            continue

        if clean_line.isdigit():
            translated_lines.append(line)
            continue

        if "-->" in clean_line:
            translated_lines.append(line)
            continue

        try:
            translated_text = translate_line_with_retry(
                translator,
                clean_line,
                target_language,
            )
            translated_lines.append(translated_text)
        except Exception as error:
            print(
                f"Translate line fallback for target={target_language}: "
                f"{clean_line} {error}"
            )
            translated_lines.append(line)

    return ensure_trailing_newline("\n".join(translated_lines))


@app.post("/translate-vtt")
def translate_vtt(request: TranslateVttRequest):
    translation_failed = False
    error_message = None

    try:
        translated_vtt = translate_vtt_text(
            request.vttContent,
            request.sourceLanguage,
            request.targetLanguage,
        )
    except Exception as error:
        translation_failed = True
        error_message = str(error)
        translated_vtt = ensure_trailing_newline(request.vttContent)
        print(
            "Translate VTT fallback:",
            request.sourceLanguage,
            request.targetLanguage,
            error,
        )

    return {
        "message": "Translate VTT successfully",
        "sourceLanguage": request.sourceLanguage,
        "targetLanguage": request.targetLanguage,
        "subtitleContent": translated_vtt,
        "translationFailed": translation_failed,
        "error": error_message,
    }
