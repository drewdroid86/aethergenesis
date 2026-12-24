import React, { useRef, useState, useEffect } from 'react';
import { Activity, Check, Copy, Crosshair, Navigation, Pause, Play, Plus, Search, Volume2, VolumeX } from 'lucide-react';
import { audioEngine } from '../audio/AudioEngine';
import { DYNAMICS_RATE, type TimeScaleMode } from '../constants/simulation';

export interface HudProps {
    uiRefs: {
        hudX: React.RefObject<HTMLSpanElement | null>;
        hudY: React.RefObject<HTMLSpanElement | null>;
        hudZ: React.RefObject<HTMLSpanElement | null>;
        hudAge?: React.RefObject<HTMLSpanElement | null>;
        globalTimelineFill?: React.RefObject<HTMLDivElement | null>;
        globalSlider?: React.RefObject<HTMLDivElement | null>;
    };
    cosmicAge?: number;
    isPlayingCosmic?: boolean;
    setIsPlayingCosmic?: (playing: boolean) => void;
    onGlobalScrubStart?: (e: React.PointerEvent) => void;
    onGlobalScrubMove?: (e: React.PointerEvent) => void;
    onGlobalScrubEnd?: () => void;
    onKeyDown?: (e: React.KeyboardEvent, isGlobal: boolean) => void;
    resetCamera?: () => void;
    centerOnStar?: () => void;
    performance: {
        tier: string;
        numStars: number;
        fps: number;
        showIndicator: boolean;
        diagnosticsEnabled?: boolean;
        setDiagnosticsEnabled?: (enabled: boolean) => void;
        diagnostics?: {
            fps: number;
            onePercentLow: number;
            frameTime: number;
            maxFrameTime: number;
            stutterCount: number;
            timeSinceLastStutter: number;
            drawCalls: number;
            triangles: number;
            geometries: number;
            textures: number;
            memoryUsage: string;
            longTaskCount: number;
            lastLongTaskDuration: number;
            longTasksLog: { duration: number; timestamp: number }[];
            totalHeroStars: number;
            activeHeroStars: number;
            sceneChildren: number;
            nbodyBodiesCount: number;
            geometriesInMemory: number;
            texturesInMemory: number;
            shaderProgramsInMemory: number;
            phaseInits: number;
            phaseDisposals: number;
            blockedDoubleInits: number;
        };
        resetDiagnostics?: () => void;
    };
    currentSeed: string;
    timeScale?: TimeScaleMode;
    setTimeScale?: (scale: TimeScaleMode) => void;
    onOpenCatalog?: () => void;
}

export const Hud: React.FC<HudProps> = ({ 
    uiRefs, 
    timeScale = 'orbital',
    performance,
    currentSeed,
}) => {
    const isDebugMode = typeof window !== 'undefined' && new URLSearchParams(window.location.search).get('debug') === '1';
    const [idCopied, setIdCopied] = useState(false);
    // Phone (<=480px): the Background Mass / Universe ID / Engine Tier /
    // Performance stats collapse behind a toggle so the header fits 390px.
    const [statsOpen, setStatsOpen] = useState(false);
    const [announcement, setAnnouncement] = useState('');
    const isFirstRenderRef = useRef(true);

    useEffect(() => {
        if (isFirstRenderRef.current) {
            isFirstRenderRef.current = false;
            return;
        }
        announce(`Timescale changed to ${timeScale}`);
    }, [timeScale]);

    const announce = (msg: string) => {
        setAnnouncement(msg);
        setTimeout(() => setAnnouncement(''), 3000);
    };

    const copyUniverseId = () => {
        audioEngine.playUiClick();
        navigator.clipboard?.writeText(currentSeed).then(() => {
            setIdCopied(true);
            announce('Universe ID copied to clipboard');
            setTimeout(() => setIdCopied(false), 2000);
        }).catch(() => {});
    };

    return (
        <>
            {/* Top HUD */}
            <nav className="absolute top-0 w-full p-4 md:p-8 flex justify-between items-start z-20 pointer-events-none max-[480px]:static max-[480px]:order-first max-[480px]:flex-col max-[480px]:items-stretch max-[480px]:gap-2">
                <div className="flex flex-col gap-1">
                <div className="flex items-center gap-3">
                    <div className="w-3 h-3 bg-indigo-500 rounded-full animate-pulse shadow-[0_0_8px_#C084FC]"></div>
                    <h1 className="text-xl font-bold tracking-[0.3em] uppercase drop-shadow-[0_0_10px_rgba(255,255,255,0.3)]">
                    ÆTHERGENESIS
                    </h1>
                    <button
                        onClick={() => {
                            audioEngine.playUiClick();
                            setStatsOpen(v => !v);
                        }}
                        className="min-[481px]:hidden ml-auto flex min-h-[44px] min-w-[44px] items-center justify-center rounded-full border border-[rgba(126,184,255,0.2)] bg-[rgba(8,8,20,0.6)] text-[#7EB8FF] pointer-events-auto"
                        aria-expanded={statsOpen}
                        aria-label={statsOpen ? 'Hide performance stats' : 'Show performance stats'}
                        title="Performance stats"
                    >
                        <Activity size={18} />
                    </button>
                </div>
                <span className="text-[10px] text-[#7EB8FF]/70 uppercase tracking-[0.2em] ml-6">
                    Simulation Phase 03: Stellar & Planetary Evolution
                </span>
                </div>
                
                <div className={`${statsOpen ? 'flex' : 'hidden'} min-[481px]:flex items-center gap-8 max-[480px]:gap-x-5 max-[480px]:gap-y-3 max-[480px]:flex-wrap max-[480px]:justify-center max-[480px]:rounded-2xl max-[480px]:px-4 bg-[rgba(8,8,20,0.6)] backdrop-blur-md border border-[rgba(126,184,255,0.2)] rounded-full px-6 py-3`}>
                <div className="flex flex-col items-center">
                    <span className="text-[9px] uppercase tracking-widest text-[#7EB8FF]">Background Mass</span>
                    <span className="font-mono text-sm">{performance.numStars.toLocaleString()} <span className="text-[#C084FC]">★</span></span>
                </div>
                <div className="w-[1px] h-6 bg-[rgba(126,184,255,0.2)]"></div>
                <div className="flex flex-col items-center">
                    <span className="text-[9px] uppercase tracking-widest text-[#7EB8FF]">Universe ID</span>
                    <button
                        onClick={copyUniverseId}
                        className="font-mono text-sm uppercase text-indigo-300 hover:text-white transition-colors focus-visible:ring-2 focus-visible:ring-[#C084FC] outline-none rounded relative group/uid pointer-events-auto"
                        aria-label={idCopied ? "Universe ID Copied" : "Copy Universe ID"}
                    >
                        <span className={`absolute -top-6 left-1/2 -translate-x-1/2 text-[10px] text-[#C084FC] transition-opacity whitespace-nowrap ${idCopied ? 'opacity-100' : 'opacity-0 group-hover/uid:opacity-100 group-focus-visible/uid:opacity-100'}`}>
                            {idCopied ? 'Copied!' : 'Copy'}
                        </span>
                        {currentSeed.substring(0, 8)}
                    </button>
                </div>
                <div className="w-[1px] h-6 bg-[rgba(126,184,255,0.2)]"></div>
                <div className="flex flex-col items-center">
                    <span className="text-[9px] uppercase tracking-widest text-[#7EB8FF]">Engine Tier</span>
                    <span className="font-mono text-sm uppercase text-indigo-300">{performance.tier}</span>
                </div>
                <div className="w-[1px] h-6 bg-[rgba(126,184,255,0.2)]"></div>
                <div className="flex flex-col items-center">
                    <span className="text-[9px] uppercase tracking-widest text-[#7EB8FF]">Performance</span>
                    <span className="font-mono text-sm">{performance.fps} <span className="text-[10px] opacity-50">FPS</span></span>
                </div>
                {performance.setDiagnosticsEnabled && (
                    <>
                        <div className="w-[1px] h-6 bg-[rgba(126,184,255,0.2)]"></div>
                        <div className="flex flex-col items-center">
                            <span className="text-[9px] uppercase tracking-widest text-[#7EB8FF]">Diagnostics</span>
                            <button
                                onClick={() => {
                                    audioEngine.playUiClick();
                                    performance.setDiagnosticsEnabled?.(!performance.diagnosticsEnabled);
                                }}
                                className={`font-mono text-xs uppercase px-2 py-0.5 pointer-events-auto rounded border focus-visible:ring-1 focus-visible:ring-[#C084FC] outline-none transition-all ${performance.diagnosticsEnabled ? 'bg-red-500/20 text-red-400 border-red-500/30' : 'text-indigo-300 hover:text-white hover:bg-white/5 border-transparent'}`}
                                aria-label="Toggle performance diagnostics panel"
                            >
                                {performance.diagnosticsEnabled ? 'ON' : 'OFF'}
                            </button>
                        </div>
                    </>
                )}
                </div>
            </nav>

            {/* Tier Down Indicator: floating toast on desktop, in-flow column
                item between the header and the deck bar on phones so it can
                never cover stacked panels, and wrapping so it fits 390px. */}
            {performance.showIndicator && (
                <div
                    className="absolute top-24 left-1/2 -translate-x-1/2 z-30 animate-bounce max-[480px]:static max-[480px]:translate-x-0 max-[480px]:order-1 max-[480px]:flex max-[480px]:justify-center max-[480px]:px-4"
                    role="alert"
                    aria-live="polite"
                >
                    <div className="bg-orange-500/20 backdrop-blur-xl border border-orange-500/50 px-6 py-2 rounded-full shadow-[0_0_20px_rgba(249,115,22,0.3)] max-[480px]:rounded-2xl max-[480px]:max-w-full">
                        <span className="text-orange-400 text-xs font-bold uppercase tracking-[0.2em] max-[480px]:whitespace-normal max-[480px]:text-center max-[480px]:text-[10px]">
                            Performance Warning: Optimizing Simulation Tier
                        </span>
                    </div>
                </div>
            )}

            {/* Performance Telemetry Overlay */}
            {performance.diagnosticsEnabled && performance.diagnostics && (
                <div 
                    className="absolute top-24 right-4 bg-[rgba(8,8,20,0.85)] backdrop-blur-xl border border-[rgba(126,184,255,0.25)] rounded-2xl p-6 w-80 text-[#7EB8FF] font-mono text-[11px] space-y-4 shadow-[0_0_30px_rgba(8,8,20,0.8)] z-30 pointer-events-auto max-[480px]:static max-[480px]:order-3 max-[480px]:w-auto max-[480px]:mx-4"
                    role="region"
                    aria-label="Performance Telemetry"
                >
                    <div className="flex items-center justify-between border-b border-[rgba(126,184,255,0.2)] pb-2">
                        <span className="text-xs font-bold uppercase tracking-widest text-white flex items-center gap-1.5">
                            <span className="w-2.5 h-2.5 rounded-full bg-red-500 animate-pulse shadow-[0_0_6px_rgba(239,68,68,0.8)]" />
                            Stutter Diagnostics
                        </span>
                        <button 
                            onClick={() => {
                                audioEngine.playUiClick();
                                performance.resetDiagnostics?.();
                            }} 
                            className="text-[9px] uppercase bg-white/5 hover:bg-white/10 text-white/70 px-2 py-0.5 rounded border border-[rgba(126,184,255,0.15)] transition-colors"
                        >
                            Reset Stats
                        </button>
                    </div>
                    
                    <div className="grid grid-cols-2 gap-3">
                        <div className="bg-white/5 rounded-xl p-3 border border-white/5">
                            <div className="text-[9px] uppercase tracking-wider text-[#7EB8FF]/60 mb-1">FPS (Avg)</div>
                            <div className="text-lg font-bold text-white flex items-baseline gap-1">
                                {performance.diagnostics.fps}
                                <span className="text-[9px] font-normal text-[#7EB8FF]/40">FPS</span>
                            </div>
                        </div>
                        <div className="bg-white/5 rounded-xl p-3 border border-white/5">
                            <div className="text-[9px] uppercase tracking-wider text-[#7EB8FF]/60 mb-1">1% Low</div>
                            <div className="text-lg font-bold text-white flex items-baseline gap-1">
                                {performance.diagnostics.onePercentLow}
                                <span className="text-[9px] font-normal text-[#7EB8FF]/40">FPS</span>
                            </div>
                        </div>
                        <div className="bg-white/5 rounded-xl p-3 border border-white/5">
                            <div className="text-[9px] uppercase tracking-wider text-[#7EB8FF]/60 mb-1">Frame Time</div>
                            <div className="text-lg font-bold text-white flex items-baseline gap-1">
                                {performance.diagnostics.frameTime.toFixed(1)}
                                <span className="text-[9px] font-normal text-[#7EB8FF]/40">ms</span>
                            </div>
                        </div>
                        <div className="bg-white/5 rounded-xl p-3 border border-white/5">
                            <div className="text-[9px] uppercase tracking-wider text-[#7EB8FF]/60 mb-1">Max Frame</div>
                            <div className="text-lg font-bold text-white flex items-baseline gap-1">
                                {performance.diagnostics.maxFrameTime.toFixed(1)}
                                <span className="text-[9px] font-normal text-[#7EB8FF]/40">ms</span>
                            </div>
                        </div>
                    </div>

                    <div className="space-y-2 border-t border-[rgba(126,184,255,0.1)] pt-3">
                        <div className="flex justify-between">
                            <span className="text-[#7EB8FF]/70">Stutters (&gt;50ms):</span>
                            <span className={`font-bold ${performance.diagnostics.stutterCount > 0 ? 'text-red-400' : 'text-green-400'}`}>
                                {performance.diagnostics.stutterCount}
                            </span>
                        </div>
                        <div className="flex justify-between">
                            <span className="text-[#7EB8FF]/70">Last Stutter:</span>
                            <span className="text-white">
                                {performance.diagnostics.timeSinceLastStutter === Infinity || performance.diagnostics.stutterCount === 0 
                                    ? 'None' 
                                    : `${(performance.diagnostics.timeSinceLastStutter / 1000).toFixed(1)}s ago`}
                            </span>
                        </div>
                        <div className="flex justify-between border-t border-[rgba(126,184,255,0.05)] pt-2 mt-1">
                            <span className="text-[#7EB8FF]/70">Main Thread Blocks:</span>
                            <span className={`font-bold ${performance.diagnostics.longTaskCount > 0 ? 'text-red-400' : 'text-green-400'}`}>
                                {performance.diagnostics.longTaskCount}
                            </span>
                        </div>
                        <div className="flex justify-between">
                            <span className="text-[#7EB8FF]/70">Last Block Duration:</span>
                            <span className="text-white font-mono">
                                {performance.diagnostics.longTaskCount === 0 
                                    ? 'None' 
                                    : `${performance.diagnostics.lastLongTaskDuration.toFixed(1)} ms`}
                            </span>
                        </div>
                        <div className="flex justify-between">
                            <span className="text-[#7EB8FF]/70">WebGL Draw Calls:</span>
                            <span className="text-white font-bold">{performance.diagnostics.drawCalls}</span>
                        </div>
                        <div className="flex justify-between">
                            <span className="text-[#7EB8FF]/70">WebGL Triangles:</span>
                            <span className="text-white">{performance.diagnostics.triangles.toLocaleString()}</span>
                        </div>
                        <div className="flex justify-between">
                            <span className="text-[#7EB8FF]/70">Geometries / Textures:</span>
                            <span className="text-white">{performance.diagnostics.geometries} / {performance.diagnostics.textures}</span>
                        </div>
                        <div className="flex justify-between border-t border-[rgba(126,184,255,0.05)] pt-2 mt-1">
                            <span className="text-[#7EB8FF]/70">JS Heap Usage:</span>
                            <span className="text-white">
                                {performance.diagnostics.memoryUsage === 'N/A' 
                                    ? 'N/A' 
                                    : `${performance.diagnostics.memoryUsage} MB`}
                            </span>
                        </div>

                        <div className="border-t border-[rgba(126,184,255,0.1)] pt-2 mt-2 space-y-1">
                            <div className="text-[8px] text-[#C084FC] uppercase tracking-wider font-bold mb-1">Suspect Collections</div>
                            <div className="flex justify-between">
                                <span className="text-[#7EB8FF]/70">Hero Stars (Act/Tot):</span>
                                <span className="text-white">{performance.diagnostics.activeHeroStars} / {performance.diagnostics.totalHeroStars}</span>
                            </div>
                            <div className="flex justify-between">
                                <span className="text-[#7EB8FF]/70">Scene Children:</span>
                                <span className="text-white">{performance.diagnostics.sceneChildren}</span>
                            </div>
                            <div className="flex justify-between">
                                <span className="text-[#7EB8FF]/70">N-Body Particles:</span>
                                <span className="text-white">{performance.diagnostics.nbodyBodiesCount}</span>
                            </div>
                            <div className="flex justify-between">
                                <span className="text-[#7EB8FF]/70">Geometries / Textures:</span>
                                <span className="text-white">{performance.diagnostics.geometriesInMemory} / {performance.diagnostics.texturesInMemory}</span>
                            </div>
                            <div className="flex justify-between">
                                <span className="text-[#7EB8FF]/70">Shader Programs:</span>
                                <span className="text-white">{performance.diagnostics.shaderProgramsInMemory}</span>
                            </div>
                            <div className="flex justify-between">
                                <span className="text-[#7EB8FF]/70">Phase Inits (total):</span>
                                <span className="text-white">{performance.diagnostics.phaseInits}</span>
                            </div>
                            <div className="flex justify-between">
                                <span className="text-[#7EB8FF]/70">Phase Disposals (total):</span>
                                <span className="text-white">{performance.diagnostics.phaseDisposals}</span>
                            </div>
                            <div className="flex justify-between text-yellow-400">
                                <span className="text-yellow-400/80">Blocked Double-Inits:</span>
                                <span className="font-bold">{performance.diagnostics.blockedDoubleInits}</span>
                            </div>
                        </div>
                    </div>
                    
                    <div className="text-[8px] text-[#7EB8FF]/40 text-center uppercase tracking-wider pt-1 border-t border-[rgba(126,184,255,0.05)]">
                        Press [D] to Toggle Panel
                    </div>
                </div>
            )}

            {/* Thread Block Log (Max 15) */}
            {isDebugMode && performance.diagnostics && (
                <div 
                    className="fixed bottom-4 right-4 bg-[rgba(12,12,28,0.95)] border border-red-500/40 rounded-xl p-4 w-80 text-[#FF7E7E] font-mono text-[10px] space-y-3 shadow-[0_0_40px_rgba(239,68,68,0.15)] z-40 pointer-events-auto backdrop-blur-xl"
                    role="region"
                    aria-label="Thread Block Log"
                >
                    <div className="flex items-center justify-between border-b border-red-500/20 pb-2">
                        <span className="text-white font-bold uppercase tracking-wider flex items-center gap-1.5">
                            <span className="w-2 h-2 rounded-full bg-red-500 animate-pulse shadow-[0_0_6px_rgba(239,68,68,0.8)]" />
                            Thread Block Log (Max 15)
                        </span>
                        <button 
                            onClick={() => {
                                audioEngine.playUiClick();
                                performance.resetDiagnostics?.();
                            }} 
                            className="text-[8px] uppercase bg-red-500/10 hover:bg-red-500/20 text-red-300 px-1.5 py-0.5 rounded border border-red-500/20 transition-colors"
                        >
                            Clear
                        </button>
                    </div>
                    <div className="max-h-40 overflow-y-auto space-y-1 pr-1 custom-scrollbar">
                        {performance.diagnostics.longTasksLog && performance.diagnostics.longTasksLog.length === 0 ? (
                            <div className="text-[#FF7E7E]/40 text-center py-4 uppercase tracking-widest text-[8px]">
                                No main thread blocks detected
                            </div>
                        ) : (
                            performance.diagnostics.longTasksLog?.slice().reverse().map((item: { duration: number; timestamp: number }, index: number) => {
                                const secAgo = ((window.performance.now() - item.timestamp) / 1000).toFixed(1);
                                return (
                                    <div key={index} className="flex justify-between items-center py-1 border-b border-white/5 last:border-b-0 hover:bg-white/5 px-1 rounded transition-colors">
                                        <span className="text-white font-bold">{item.duration.toFixed(1)} ms</span>
                                        <span className="text-[#FF7E7E]/60">{secAgo}s ago</span>
                                    </div>
                                );
                            })
                        )}
                    </div>
                </div>
            )}

            {/* Hidden DOM elements preserving refs for engine coordinate updates */}
            <div className="sr-only" aria-hidden="true">
                <span ref={uiRefs.hudX}>0.0000</span>
                <span ref={uiRefs.hudY}>0.0000</span>
                <span ref={uiRefs.hudZ}>0.0000</span>
            </div>

            {/* Screen Reader Announcements */}
            <div className="sr-only" role="region" aria-live="polite">
                {announcement}
            </div>
        </>
    );
};

export interface CosmicAgeCardProps {
    cosmicAge: number;
    isPlayingCosmic: boolean;
    setIsPlayingCosmic: (playing: boolean) => void;
    timeScale: TimeScaleMode;
    setTimeScale: (scale: TimeScaleMode) => void;
    onGlobalScrubStart: (e: React.PointerEvent) => void;
    onGlobalScrubMove: (e: React.PointerEvent) => void;
    onGlobalScrubEnd: () => void;
    onKeyDown: (e: React.KeyboardEvent, isCosmic: boolean) => void;
    uiRefs: {
        globalSlider?: React.RefObject<HTMLDivElement | null>;
        globalTimelineFill?: React.RefObject<HTMLDivElement | null>;
        hudAge?: React.RefObject<HTMLSpanElement | null>;
    };
    currentSeed: string;
    className?: string;
}

/**
 * Self-contained cosmic age timeline scrubber card.
 * Slotted into BottomHud center prop without absolute positioning wrappers.
 */
export const CosmicAgeCard: React.FC<CosmicAgeCardProps> = ({
    cosmicAge,
    isPlayingCosmic,
    setIsPlayingCosmic,
    timeScale,
    setTimeScale,
    onGlobalScrubStart,
    onGlobalScrubMove,
    onGlobalScrubEnd,
    onKeyDown,
    uiRefs,
    currentSeed,
    className = '',
}) => {
    const [shareCopied, setShareCopied] = useState(false);
    const [isDragging, setIsDragging] = useState(false);
    const isDraggingRef = useRef(false);
    const onGlobalScrubEndRef = useRef(onGlobalScrubEnd);

    useEffect(() => {
        onGlobalScrubEndRef.current = onGlobalScrubEnd;
    }, [onGlobalScrubEnd]);

    useEffect(() => {
        return () => {
            if (isDraggingRef.current) {
                isDraggingRef.current = false;
                onGlobalScrubEndRef.current();
            }
        };
    }, []);

    const shareUniverse = () => {
        audioEngine.playUiClick();
        const url = new URL(window.location.href);
        url.searchParams.set('seed', currentSeed);
        navigator.clipboard?.writeText(url.toString()).then(() => {
            setShareCopied(true);
            setTimeout(() => setShareCopied(false), 2000);
        }).catch(() => {});
    };

    const handlePointerDown = (e: React.PointerEvent) => {
        isDraggingRef.current = true;
        setIsDragging(true);
        try {
            (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
        } catch {
            // Ignored
        }
        onGlobalScrubStart(e);
    };

    const handlePointerMove = (e: React.PointerEvent) => {
        if (isDragging) onGlobalScrubMove(e);
    };

    const endGlobalScrub = (e: React.PointerEvent) => {
        if (!isDraggingRef.current && !isDragging) return;
        isDraggingRef.current = false;
        setIsDragging(false);
        try {
            (e.currentTarget as HTMLElement).releasePointerCapture(e.pointerId);
        } catch {
            // Ignored
        }
        onGlobalScrubEnd();
    };

    const handlePointerUp = (e: React.PointerEvent) => {
        endGlobalScrub(e);
    };

    const handlePointerCancel = (e: React.PointerEvent) => {
        endGlobalScrub(e);
    };

    return (
        <div className={`flex flex-col items-center gap-3 sm:gap-4 w-full min-w-0 max-w-full sm:max-w-md md:max-w-[300px] lg:max-w-xl pointer-events-none ${className}`.trim()}>
            <div className="w-full min-w-0 px-4 py-3 sm:px-6 lg:px-8 sm:py-4 bg-[rgba(8,8,20,0.6)] backdrop-blur-2xl border border-[rgba(126,184,255,0.2)] rounded-2xl flex flex-col items-center group pointer-events-auto">
                <div className="flex flex-wrap justify-between w-full items-center gap-2 mb-3">
                    <span className="text-[9px] uppercase tracking-widest text-[#7EB8FF] truncate">
                        Stellar Age (Gyr) <span className="text-white/50 ml-1.5">· Orbital {timeScale === 'cosmic' ? `×${DYNAMICS_RATE.cosmic} yr/s` : timeScale === 'orbital' ? `×${DYNAMICS_RATE.orbital} yr/s` : '1×'}</span> <span className="opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 transition-opacity ml-2 text-[8px] text-[#C084FC] hidden sm:inline">[Arrows to Seek]</span>
                    </span>
                    <div className="flex flex-wrap items-center justify-end gap-1.5 sm:gap-2 min-w-0 max-w-full">
                        <div
                            className="flex bg-[rgba(8,8,20,0.8)] border border-[rgba(126,184,255,0.2)] rounded-full p-0.5 pointer-events-auto mr-2 relative group/timescale"
                            role="radiogroup"
                            aria-label="Simulation timescale"
                            aria-keyshortcuts="t"
                        >
                            <span className="absolute -top-6 left-1/2 -translate-x-1/2 text-[10px] text-[#C084FC] opacity-0 group-hover/timescale:opacity-100 group-focus-within/timescale:opacity-100 transition-opacity whitespace-nowrap">
                                [T] Scale
                            </span>
                            <button 
                                onClick={() => {
                                    audioEngine.playUiClick();
                                    setTimeScale('orbital');
                                }}
                                className={`px-3 py-1 text-[9px] uppercase tracking-wider rounded-full transition-colors focus-visible:ring-1 focus-visible:ring-[#7EB8FF] outline-none ${timeScale === 'orbital' ? 'bg-[#7EB8FF]/20 text-[#7EB8FF]' : 'text-white/40 hover:text-white'}`}
                                title="Slow orbital motion (steady cosmic age)"
                                role="radio"
                                aria-checked={timeScale === 'orbital'}
                                aria-label="Orbital timescale: slow planetary motion with steady cosmic age"
                            >
                                Orbital
                            </button>
                            <button 
                                onClick={() => {
                                    audioEngine.playUiClick();
                                    setTimeScale('cosmic');
                                }}
                                className={`px-3 py-1 text-[9px] uppercase tracking-wider rounded-full transition-colors focus-visible:ring-1 focus-visible:ring-[#7EB8FF] outline-none ${timeScale === 'cosmic' ? 'bg-[#7EB8FF]/20 text-[#7EB8FF]' : 'text-white/40 hover:text-white'}`}
                                title="1 second = 200 Million Years"
                                role="radio"
                                aria-checked={timeScale === 'cosmic'}
                                aria-label="Cosmic timescale: 1 second equals 200 Million Years"
                            >
                                Cosmic
                            </button>
                            <button 
                                onClick={() => {
                                    audioEngine.playUiClick();
                                    setTimeScale('realtime');
                                }}
                                className={`px-3 py-1 text-[9px] uppercase tracking-wider rounded-full transition-colors focus-visible:ring-1 focus-visible:ring-[#C084FC] outline-none ${timeScale === 'realtime' ? 'bg-[#C084FC]/20 text-[#C084FC]' : 'text-white/40 hover:text-white'}`}
                                title="1 second = 1 second"
                                role="radio"
                                aria-checked={timeScale === 'realtime'}
                                aria-label="Realtime timescale: 1 second equals 1 second"
                            >
                                Realtime
                            </button>
                        </div>
                        <button
                            onClick={shareUniverse}
                            className="flex items-center gap-1.5 px-3 py-1 bg-[#C084FC]/10 border border-[#C084FC]/30 rounded-full text-[9px] uppercase tracking-wider text-[#C084FC] hover:bg-[#C084FC]/20 transition-colors pointer-events-auto focus-visible:ring-2 focus-visible:ring-[#C084FC] outline-none"
                            aria-label={shareCopied ? "Universe Seed URL Copied" : "Copy Universe Seed URL to clipboard"}
                            title="Copy Universe Seed URL"
                        >
                            {shareCopied ? <Check size={10} /> : <Copy size={10} />}
                            {shareCopied ? "Copied" : "Share Universe"}
                        </button>
                        <button
                            onClick={() => {
                                audioEngine.playUiClick();
                                setIsPlayingCosmic(!isPlayingCosmic);
                            }}
                            className="text-white/40 hover:text-white transition-colors focus-visible:ring-2 focus-visible:ring-[#C084FC] outline-none rounded relative group/play"
                            aria-label={isPlayingCosmic ? "Pause cosmic simulation" : "Play cosmic simulation"}
                            title={isPlayingCosmic ? "Pause Cosmic Simulation" : "Play Cosmic Simulation"}
                            aria-keyshortcuts="Space"
                        >
                            <span className="absolute -top-6 left-1/2 -translate-x-1/2 text-[10px] text-[#C084FC] opacity-0 group-hover/play:opacity-100 group-focus-visible/play:opacity-100 transition-opacity whitespace-nowrap">
                                [Space]
                            </span>
                            {isPlayingCosmic ? <Pause size={14} /> : <Play size={14} />}
                        </button>
                    </div>
                </div>
                
                <div 
                    ref={uiRefs.globalSlider}
                    role="slider"
                    tabIndex={0}
                    aria-label="Global cosmic age timeline"
                    aria-valuemin={0}
                    aria-valuemax={14}
                    aria-valuenow={parseFloat(cosmicAge.toFixed(2))}
                    className="w-full h-3 bg-white/10 rounded-full overflow-hidden cursor-ew-resize touch-none relative focus-visible:ring-2 focus-visible:ring-[#C084FC] outline-none"
                    onPointerDown={handlePointerDown}
                    onPointerMove={handlePointerMove}
                    onPointerUp={handlePointerUp}
                    onPointerCancel={handlePointerCancel}
                    onLostPointerCapture={handlePointerCancel}
                    onKeyDown={(e) => onKeyDown(e, true)}
                >
                    <div ref={uiRefs.globalTimelineFill} className="h-full bg-gradient-to-r from-[#7EB8FF] to-[#C084FC]" style={{width: `${(cosmicAge / 14.0) * 100}%`}}></div>
                    <div className="absolute inset-0 bg-white/20 opacity-0 group-hover:opacity-100 transition-opacity"></div>
                </div>
                <span className="font-mono text-2xl font-light tracking-wider mt-2" ref={uiRefs.hudAge}>{cosmicAge.toFixed(2)}</span>
            </div>
            <p className="text-[10px] text-[#7EB8FF]/50 italic text-center pointer-events-none">"Scrub to T=0 to observe pre-stellar plasma state."</p>
        </div>
    );
};

export interface HudActionButtonsProps {
    onOpenCatalog?: () => void;
    resetCamera: () => void;
    centerOnStar: () => void;
    onSpawnBody?: () => void;
    onDestruction?: (kind: 'supernova' | 'black-hole') => void;
    className?: string;
}

/**
 * Self-contained bottom-right action controls cluster (Audio, Catalog, Reset, Focus, Spawn).
 * Slotted into BottomHud right prop.
 */
export const HudActionButtons: React.FC<HudActionButtonsProps> = ({
    onOpenCatalog,
    resetCamera,
    centerOnStar,
    onSpawnBody,
    onDestruction,
    className = '',
}) => {
    const [isMuted, setIsMuted] = useState(() => audioEngine.getIsMuted());

    return (
        <div className={`flex flex-col items-center md:items-end gap-2 text-center md:text-right ${className}`.trim()}>
            {onDestruction && (
                <div className="grid grid-cols-2 gap-2 w-full pointer-events-auto">
                    <button type="button" onClick={() => onDestruction('supernova')}
                        title="Stage a supernova and watch its planets break apart"
                        className="min-h-11 px-2 rounded-md border border-orange-400/50 bg-orange-950/80 text-orange-100 text-[10px] font-semibold focus-visible:ring-2 focus-visible:ring-orange-300">
                        Supernova
                    </button>
                    <button type="button" onClick={() => onDestruction('black-hole')}
                        title="Send four planets on plunging orbits into a black hole"
                        className="min-h-11 px-2 rounded-md border border-violet-400/50 bg-violet-950/80 text-violet-100 text-[10px] font-semibold focus-visible:ring-2 focus-visible:ring-violet-300">
                        Feed black hole
                    </button>
                </div>
            )}
            {onSpawnBody && (
                <button 
                    type="button"
                    onClick={() => {
                        audioEngine.playUiClick();
                        onSpawnBody();
                    }}
                    className="pointer-events-auto flex items-center justify-center gap-1.5 py-1.5 px-3 w-full rounded-md bg-[#C084FC]/15 hover:bg-[#C084FC]/30 border border-[#C084FC]/40 text-white font-semibold text-[9px] uppercase tracking-wider transition-colors cursor-pointer outline-none focus-visible:ring-2 focus-visible:ring-[#C084FC] backdrop-blur-md"
                    title="Spawn gravitating body at default orbit [1 AU]"
                    aria-label="Spawn Body"
                    data-testid="spawn-body-btn"
                >
                    <Plus size={11} className="text-[#C084FC]" />
                    <span>Spawn Body</span>
                </button>
            )}
            <div className="grid grid-cols-4 gap-2 pointer-events-auto">
                <button 
                    onClick={() => {
                        audioEngine.init();
                        audioEngine.playUiClick();
                        const muted = audioEngine.toggleMute();
                        setIsMuted(muted);
                    }}
                    className="w-12 h-12 flex items-center justify-center bg-[rgba(8,8,20,0.6)] border border-[rgba(126,184,255,0.2)] rounded-md backdrop-blur-md transition-colors hover:bg-[rgba(126,184,255,0.1)] cursor-pointer focus-visible:ring-2 focus-visible:ring-[#C084FC] outline-none relative group/audio"
                    aria-label="Toggle ambient audio drone and sound effects" title="Toggle Audio"
                >
                    <span className="absolute -top-6 left-1/2 -translate-x-1/2 text-[10px] text-[#C084FC] opacity-0 group-hover/audio:opacity-100 group-focus-visible/audio:opacity-100 transition-opacity whitespace-nowrap">
                        Audio
                    </span>
                    {isMuted ? <VolumeX size={16} className="text-red-400" /> : <Volume2 size={16} className="text-[#7EB8FF]" />}
                </button>

                {onOpenCatalog && (
                    <button 
                        onClick={() => {
                            audioEngine.playUiClick();
                            onOpenCatalog();
                        }}
                        className="w-12 h-12 flex items-center justify-center bg-[rgba(8,8,20,0.6)] border border-[rgba(126,184,255,0.2)] rounded-md backdrop-blur-md transition-colors hover:bg-[rgba(126,184,255,0.1)] cursor-pointer focus-visible:ring-2 focus-visible:ring-[#C084FC] outline-none relative group/catalog"
                        aria-label="Open Astronomical Catalog & Presets" title="Catalog Search"
                    >
                        <span className="absolute -top-6 left-1/2 -translate-x-1/2 text-[10px] text-[#C084FC] opacity-0 group-hover/catalog:opacity-100 group-focus-visible/catalog:opacity-100 transition-opacity whitespace-nowrap">
                            Catalog
                        </span>
                        <Search size={16} className="text-[#C084FC]" />
                    </button>
                )}

                <button 
                    onClick={() => {
                        audioEngine.playUiClick();
                        resetCamera();
                    }}
                    className="w-12 h-12 flex items-center justify-center bg-[rgba(8,8,20,0.6)] border border-[rgba(126,184,255,0.2)] rounded-md backdrop-blur-md transition-colors hover:bg-[rgba(126,184,255,0.1)] cursor-pointer focus-visible:ring-2 focus-visible:ring-[#C084FC] outline-none relative group/reset"
                    aria-label="Reset camera position and orientation" title="Reset Camera [R]"
                    aria-keyshortcuts="r"
                >
                    <span className="absolute -top-6 left-1/2 -translate-x-1/2 text-[10px] text-[#C084FC] opacity-0 group-hover/reset:opacity-100 group-focus-visible/reset:opacity-100 transition-opacity whitespace-nowrap">
                        [R] Reset
                    </span>
                    <Crosshair size={16} className="text-[#7EB8FF]" />
                </button>

                <button 
                    onClick={() => {
                        audioEngine.playUiClick();
                        centerOnStar();
                    }}
                    className="w-12 h-12 flex items-center justify-center bg-[rgba(8,8,20,0.6)] border border-[rgba(126,184,255,0.2)] rounded-md backdrop-blur-md transition-colors hover:bg-[rgba(126,184,255,0.1)] cursor-pointer focus-visible:ring-2 focus-visible:ring-[#C084FC] outline-none relative group/focus"
                    aria-label="Center camera on selected star" title="Focus on Star [F]"
                    aria-keyshortcuts="f"
                >
                    <span className="absolute -top-6 left-1/2 -translate-x-1/2 text-[10px] text-[#C084FC] opacity-0 group-hover/focus:opacity-100 group-focus-visible/focus:opacity-100 transition-opacity whitespace-nowrap">
                        [F] Focus
                    </span>
                    <Navigation size={16} className="text-[#C084FC]" />
                </button>
            </div>
            <span className="text-[9px] uppercase tracking-widest text-[#7EB8FF]/60 mt-1">Stellar Raycasting Active</span>
        </div>
    );
};
