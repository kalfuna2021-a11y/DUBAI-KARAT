
import React, { useEffect, useRef, useState } from 'react';
import { Video, VideoOff, Mic, MicOff, PhoneOff, Loader2, Sparkles, User, ShieldCheck, AlertTriangle } from 'lucide-react';
import { GoogleGenAI, LiveServerMessage, Modality } from "@google/genai";
import { AssistantCharacterId, Language, GoldMarketData, UserProfile } from '../types';
import { buildLiveSystemInstruction, decodeBase64, encodeBase64 } from '../services/geminiService';

interface LiveConsultationProps {
  language: Language;
  characterId: AssistantCharacterId;
  voice?: string;
  marketContext: GoldMarketData;
  userProfile: UserProfile;
  onClose: () => void;
  onCallEnd?: (durationSeconds: number) => void;
}

const LiveConsultation: React.FC<LiveConsultationProps> = ({
  language,
  characterId,
  voice = "Zephyr",
  marketContext,
  userProfile,
  onClose,
  onCallEnd
}) => {
  const [isActive, setIsActive] = useState(false);
  const [isConnecting, setIsConnecting] = useState(true);
  const [isMicOn, setIsMicOn] = useState(true);
  const [isCameraOn, setIsCameraOn] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const videoRef = useRef<HTMLVideoElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const audioContextRef = useRef<AudioContext | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const sessionRef = useRef<any>(null);
  const nextStartTimeRef = useRef<number>(0);
  const startTimeRef = useRef<number | null>(null);

  const isAr = language === 'ar';

  useEffect(() => {
    startSession();
    return () => {
      cleanup();
    };
  }, []);

  const cleanup = () => {
    if (streamRef.current) {
      streamRef.current.getTracks().forEach(track => track.stop());
    }
    if (sessionRef.current) {
      sessionRef.current.close();
    }
    if (audioContextRef.current) {
      audioContextRef.current.close();
    }
  };

  const startSession = async () => {
    try {
      setIsConnecting(true);
      setError(null);

      // 1. Get Media Stream
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true
        },
        video: { width: 640, height: 480 }
      });
      streamRef.current = stream;
      if (videoRef.current) {
        videoRef.current.srcObject = stream;
      }

      // 2. Setup Audio Context for playback
      audioContextRef.current = new (window.AudioContext || (window as any).webkitAudioContext)({ sampleRate: 24000 });
      nextStartTimeRef.current = audioContextRef.current.currentTime;

      // 3. Connect to Gemini Live
      const ai = new GoogleGenAI({ apiKey: process.env.API_KEY });
      const systemInstruction = buildLiveSystemInstruction(characterId, language, marketContext, userProfile);

      const session = await ai.live.connect({
        model: "gemini-2.5-flash-native-audio-preview-09-2025",
        config: {
          responseModalities: [Modality.AUDIO],
          speechConfig: {
            voiceConfig: { prebuiltVoiceConfig: { voiceName: voice as any } },
          },
          systemInstruction,
        },
        callbacks: {
          onopen: () => {
            setIsActive(true);
            setIsConnecting(false);
            startTimeRef.current = Date.now();
            startStreaming(session);
          },
          onmessage: async (message: LiveServerMessage) => {
            if (message.serverContent?.modelTurn?.parts?.[0]?.inlineData?.data) {
              const base64Audio = message.serverContent.modelTurn.parts[0].inlineData.data;
              playAudioChunk(base64Audio);
            }
            if (message.serverContent?.interrupted) {
              // Handle interruption if needed
            }
          },
          onerror: (err) => {
            console.error("Live API Error:", err);
            setError(isAr ? "حدث خطأ في الاتصال" : "Connection error occurred");
          },
          onclose: () => {
            setIsActive(false);
            onClose();
          }
        }
      });
      sessionRef.current = session;

    } catch (err: any) {
      console.error("Failed to start live session:", err);
      setError(isAr ? "فشل الوصول إلى الكاميرا أو الميكروفون" : "Failed to access camera or microphone");
      setIsConnecting(false);
    }
  };

  const startStreaming = (session: any) => {
    if (!streamRef.current) return;

    // Audio Streaming
    const audioContext = new AudioContext({ sampleRate: 16000 });
    const source = audioContext.createMediaStreamSource(streamRef.current);
    const processor = audioContext.createScriptProcessor(4096, 1, 1);

    processor.onaudioprocess = (e) => {
      if (!isMicOn) return;
      const inputData = e.inputBuffer.getChannelData(0);
      const pcmData = new Int16Array(inputData.length);
      for (let i = 0; i < inputData.length; i++) {
        pcmData[i] = Math.max(-1, Math.min(1, inputData[i])) * 0x7FFF;
      }
      session.sendRealtimeInput({
        media: { data: encodeBase64(new Uint8Array(pcmData.buffer)), mimeType: 'audio/pcm;rate=16000' }
      });
    };

    source.connect(processor);
    processor.connect(audioContext.destination);

    // Video Streaming (Frames)
    const sendFrame = () => {
      if (!isCameraOn || !isActive) return;
      if (videoRef.current && canvasRef.current) {
        const ctx = canvasRef.current.getContext('2d');
        if (ctx) {
          ctx.drawImage(videoRef.current, 0, 0, 320, 240);
          const base64Data = canvasRef.current.toDataURL('image/jpeg', 0.5).split(',')[1];
          session.sendRealtimeInput({
            media: { data: base64Data, mimeType: 'image/jpeg' }
          });
        }
      }
      setTimeout(sendFrame, 1000); // Send 1 frame per second to save bandwidth
    };
    sendFrame();
  };

  const playAudioChunk = async (base64Data: string) => {
    if (!audioContextRef.current) return;
    try {
      const arrayBuffer = decodeBase64(base64Data).buffer;
      const dataInt16 = new Int16Array(arrayBuffer);
      const float32Data = new Float32Array(dataInt16.length);
      for (let i = 0; i < dataInt16.length; i++) {
        float32Data[i] = dataInt16[i] / 32768.0;
      }

      const audioBuffer = audioContextRef.current.createBuffer(1, float32Data.length, 24000);
      audioBuffer.getChannelData(0).set(float32Data);

      const source = audioContextRef.current.createBufferSource();
      source.buffer = audioBuffer;
      source.playbackRate.value = userProfile.speechRate;
      source.connect(audioContextRef.current.destination);

      const startTime = Math.max(audioContextRef.current.currentTime, nextStartTimeRef.current);
      source.start(startTime);
      nextStartTimeRef.current = startTime + (audioBuffer.duration / userProfile.speechRate);
    } catch (err) {
      console.error("Error playing audio chunk:", err);
    }
  };

  const toggleMic = () => {
    if (streamRef.current) {
      const audioTrack = streamRef.current.getAudioTracks()[0];
      if (audioTrack) {
        audioTrack.enabled = !audioTrack.enabled;
        setIsMicOn(audioTrack.enabled);
      }
    }
  };

  const toggleCamera = () => {
    if (streamRef.current) {
      const videoTrack = streamRef.current.getVideoTracks()[0];
      if (videoTrack) {
        videoTrack.enabled = !videoTrack.enabled;
        setIsCameraOn(videoTrack.enabled);
      }
    }
  };

  const handleClose = () => {
    if (startTimeRef.current && onCallEnd) {
      const duration = Math.floor((Date.now() - startTimeRef.current) / 1000);
      onCallEnd(duration);
    }
    onClose();
  };

  return (
    <div className="fixed inset-0 z-[200] bg-slate-950 flex flex-col items-center justify-center p-4 md:p-10 animate-in fade-in duration-500">
      <div className="absolute inset-0 overflow-hidden opacity-20">
        <div className="absolute top-1/4 left-1/4 w-96 h-96 bg-amber-500/20 rounded-full blur-3xl animate-pulse" />
        <div className="absolute bottom-1/4 right-1/4 w-96 h-96 bg-amber-500/10 rounded-full blur-3xl animate-pulse delay-1000" />
      </div>

      <div className="relative w-full max-w-6xl aspect-video bg-slate-900 rounded-[3rem] border border-white/10 shadow-2xl overflow-hidden flex flex-col md:flex-row">
        {/* Main Video Area */}
        <div className="flex-1 relative bg-black">
          {isConnecting ? (
            <div className="absolute inset-0 flex flex-col items-center justify-center gap-4 text-white">
              <Loader2 className="animate-spin text-amber-500" size={48} />
              <p className="font-bold serif text-xl">{isAr ? 'جاري الاتصال بالخبير...' : 'Connecting to expert...'}</p>
            </div>
          ) : error ? (
            <div className="absolute inset-0 flex flex-col items-center justify-center gap-4 text-rose-500 p-10 text-center">
              <AlertTriangle size={64} />
              <p className="font-bold text-xl">{error}</p>
              <button onClick={onClose} className="px-8 py-3 bg-slate-800 text-white rounded-2xl font-bold">{isAr ? 'إغلاق' : 'Close'}</button>
            </div>
          ) : (
            <>
              {/* Local Video Preview */}
              <video 
                ref={videoRef} 
                autoPlay 
                muted 
                playsInline 
                className={`w-full h-full object-cover transition-opacity duration-500 ${isCameraOn ? 'opacity-100' : 'opacity-0'}`}
              />
              {!isCameraOn && (
                <div className="absolute inset-0 flex items-center justify-center bg-slate-900">
                  <div className="w-32 h-32 bg-slate-800 rounded-full flex items-center justify-center">
                    <User size={64} className="text-slate-600" />
                  </div>
                </div>
              )}
              
              {/* Overlay Info */}
              <div className="absolute top-8 left-8 flex items-center gap-3 bg-black/40 backdrop-blur-md px-4 py-2 rounded-full border border-white/10">
                <div className="w-2 h-2 bg-emerald-500 rounded-full animate-pulse" />
                <span className="text-xs font-bold text-white uppercase tracking-widest">{isAr ? 'مباشر' : 'Live'}</span>
              </div>

              {/* Expert Avatar Overlay (Since it's voice-only output for now) */}
              <div className="absolute inset-0 pointer-events-none flex flex-col items-center justify-center">
                <div className="w-48 h-48 rounded-full border-4 border-amber-500/30 flex items-center justify-center relative">
                  <div className="absolute inset-0 rounded-full border-4 border-amber-500 animate-ping opacity-20" />
                  <div className="w-40 h-40 bg-amber-500/10 rounded-full flex items-center justify-center backdrop-blur-sm">
                    <Sparkles size={64} className="text-amber-500" />
                  </div>
                </div>
                <div className="mt-8 text-center">
                   <h3 className="text-2xl font-bold text-white serif">{isAr ? 'المساعد الذكي' : 'AI Expert'}</h3>
                   <p className="text-amber-500 font-bold text-sm uppercase tracking-widest mt-2">{isAr ? 'يستمع الآن...' : 'Listening...'}</p>
                </div>
              </div>
            </>
          )}
          
          <canvas ref={canvasRef} width={320} height={240} className="hidden" />
        </div>

        {/* Controls Sidebar */}
        <div className="w-full md:w-24 bg-slate-950/80 backdrop-blur-xl border-t md:border-t-0 md:border-l border-white/10 p-4 md:py-10 flex md:flex-col items-center justify-around md:justify-center gap-6">
          <button 
            onClick={toggleMic}
            className={`w-14 h-14 rounded-2xl flex items-center justify-center transition-all ${isMicOn ? 'bg-slate-800 text-white hover:bg-slate-700' : 'bg-rose-500 text-white'}`}
          >
            {isMicOn ? <Mic size={24} /> : <MicOff size={24} />}
          </button>
          
          <button 
            onClick={toggleCamera}
            className={`w-14 h-14 rounded-2xl flex items-center justify-center transition-all ${isCameraOn ? 'bg-slate-800 text-white hover:bg-slate-700' : 'bg-rose-500 text-white'}`}
          >
            {isCameraOn ? <Video size={24} /> : <VideoOff size={24} />}
          </button>

          <div className="flex-1 hidden md:block" />

          <button 
            onClick={handleClose}
            className="w-14 h-14 bg-rose-500 text-white rounded-2xl flex items-center justify-center hover:bg-rose-600 transition-all shadow-lg shadow-rose-500/20"
          >
            <PhoneOff size={24} />
          </button>
        </div>
      </div>

      {/* Security Badge */}
      <div className="mt-8 flex items-center gap-2 text-slate-500">
        <ShieldCheck size={16} className="text-emerald-500" />
        <span className="text-[10px] font-bold uppercase tracking-widest">
          {isAr ? 'اتصال مشفر وآمن بالكامل' : 'Fully Encrypted & Secure Connection'}
        </span>
      </div>
    </div>
  );
};

export default LiveConsultation;
