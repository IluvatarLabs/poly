// AudioWorkletProcessor capturing mono Float32 PCM frames and RMS level off the main thread.
class PolyPcmCaptureProcessor extends AudioWorkletProcessor {
  process(inputs) {
    const channel = inputs[0]?.[0];
    if (!channel || !channel.length) return true;
    const samples = new Float32Array(channel);
    let sum = 0;
    for (let i = 0; i < samples.length; i += 1) sum += samples[i] * samples[i];
    const rms = Math.sqrt(sum / samples.length);
    this.port.postMessage({ samples, rms }, [samples.buffer]);
    return true;
  }
}

registerProcessor('poly-pcm-capture', PolyPcmCaptureProcessor);
