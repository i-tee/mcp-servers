# Local speech-to-text for telegram-mcp's get_voice_text: whisper.cpp server, no internet at runtime.
# Built on the VDS itself (GGML_NATIVE=ON: uses exactly the CPU features this host has).
# If the VDS ever moves to another CPU and the container dies with "Illegal instruction", rebuild it.

# ---- build: whisper.cpp at a pinned tag ----
FROM debian:bookworm-slim AS build
RUN apt-get update && apt-get install -y --no-install-recommends build-essential cmake git ca-certificates curl \
    && rm -rf /var/lib/apt/lists/*
ARG WHISPER_VERSION=v1.9.6
RUN git clone --depth 1 --branch ${WHISPER_VERSION} https://github.com/ggml-org/whisper.cpp /src
WORKDIR /src
RUN cmake -B build -DCMAKE_BUILD_TYPE=Release -DGGML_NATIVE=ON -DBUILD_SHARED_LIBS=OFF \
      -DWHISPER_BUILD_TESTS=OFF -DWHISPER_BUILD_EXAMPLES=ON -DWHISPER_SDL2=OFF \
    && cmake --build build -j2 --target whisper-server whisper-cli

# ---- model: pinned file, checked against the sha256 Hugging Face publishes ----
# Measured on this VDS (Xeon E5-2670, AVX without AVX2, 2 threads), 66 s of speech:
#   small-q8_0 66 s, small-q5_1 93 s, small f16 267 s; large-v3-turbo-q5_0 ~10x slower. base is not faster enough
#   to pay for its worse Russian. So: small-q8_0, about real time.
ARG MODEL=ggml-small-q8_0.bin
ARG MODEL_SHA256=49c8fb02b65e6049d5fa6c04f81f53b867b5ec9540406812c643f177317f779f
RUN curl -fsSL -o /model.bin https://huggingface.co/ggerganov/whisper.cpp/resolve/main/${MODEL} \
    && echo "${MODEL_SHA256}  /model.bin" | sha256sum -c -

# ---- runtime: server + ffmpeg (Telegram voices are OGG/Opus), non-root ----
FROM debian:bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg curl && rm -rf /var/lib/apt/lists/* \
    && useradd -r -u 10001 whisper
COPY --from=build /src/build/bin/whisper-server /src/build/bin/whisper-cli /usr/local/bin/
COPY --from=build /model.bin /models/model.bin
USER whisper
WORKDIR /tmp
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s CMD curl -fs http://127.0.0.1:8080/ >/dev/null || exit 1
# --convert: any audio -> 16 kHz WAV via ffmpeg in /tmp. -l auto: language detected per file.
CMD ["whisper-server", "-m", "/models/model.bin", "-t", "2", "--host", "0.0.0.0", "--port", "8080", "--convert", "-l", "auto"]
