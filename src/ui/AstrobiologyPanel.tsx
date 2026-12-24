import React, { useState } from 'react';
import { motion, AnimatePresence } from 'motion/react';
import { Activity, Droplets, Thermometer, ShieldAlert, Copy, Check, X, Leaf, Snowflake, Flame, CircleOff, Radiation, Wind, Skull, Sparkles, Dna } from 'lucide-react';
import { HabitabilityState } from '../simulation/AstrobiologyEngine';

interface AstrobiologyPanelProps {
    data: HabitabilityState[];
    selectedStar: any;
    onClose?: () => void;
    constantsOpen?: boolean;
    phoneHidden?: boolean;
    onPhoneSwitch?: () => void;
}

export const AstrobiologyPanel: React.FC<AstrobiologyPanelProps> = ({
    data,
    selectedStar,
    onClose,
    constantsOpen = false,
    phoneHidden = false,
    onPhoneSwitch
}) => {
    const [copied, setCopied] = useState(false);
    const [announcement, setAnnouncement] = useState('');

    const getClimateIcon = (state: string) => {
        switch (state) {
            case 'habitable': return <Leaf className="w-4 h-4 mr-2 text-emerald-400" aria-hidden="true" />;
            case 'snowball': return <Snowflake className="w-4 h-4 mr-2 text-blue-300" aria-hidden="true" />;
            case 'moist_greenhouse': return <Flame className="w-4 h-4 mr-2 text-orange-400" aria-hidden="true" />;
            default: return <CircleOff className="w-4 h-4 mr-2 opacity-50" aria-hidden="true" />;
        }
    };

    const announce = (msg: string) => {
        setAnnouncement(msg);
        setTimeout(() => setAnnouncement(''), 3000);
    };

    const copyReport = () => {
        const report = data.map((planet, i) => {
            const tempC = (Number.isFinite(planet.surfaceTemperature_K) ? planet.surfaceTemperature_K : 273.15) - 273.15;
            const habPct = (Number.isFinite(planet.compositeScore) ? planet.compositeScore : 0) * 100;
            const bioPct = (Number.isFinite(planet.biomass) ? planet.biomass : 0) * 100;
            return `Planet ${i + 1} (${planet.climateState.replace('_', ' ')})
- Surface Temp: ${tempC.toFixed(1)}°C
- Habitability: ${habPct.toFixed(1)}%
- Biomass: ${bioPct.toFixed(1)}%
- Extinction Risk: ${planet.extinctionRiskLevel.replace('_', ' ')}
${planet.civilizationTier > 0 ? `- Civilization: Type ${planet.civilizationTier}` : ''}`;
        }).join('\n\n');

        const header = `Astrobiology Report: System ${selectedStar.displayName || selectedStar.physicsId.substring(0, 8)}\n\n`;

        navigator.clipboard?.writeText(header + report).then(() => {
            setCopied(true);
            announce('Astrobiology report copied to clipboard');
            setTimeout(() => setCopied(false), 2000);
        }).catch(() => {});
    };

    return (
        <motion.div
            initial={{ opacity: 0, x: -20, filter: 'blur(10px)' }}
            animate={{ opacity: 1, x: 0, filter: 'blur(0px)' }}
            exit={{ opacity: 0, x: -20, filter: 'blur(10px)' }}
            role="region"
            aria-label="Astrobiology Report"
            className={`absolute left-4 top-24 max-[480px]:top-[calc(40vh_+_0.5rem)] w-[calc(100vw-2rem)] max-w-80 max-h-[34vh] max-[480px]:max-h-[21vh] md:left-6 md:w-80 md:max-h-[calc(100vh-8rem)] overflow-y-auto pointer-events-auto custom-scrollbar z-10${constantsOpen ? ' min-[481px]:top-[calc(60vh_+_17rem)] max-[480px]:top-[calc(40vh_+_0.75rem)]' : ''}${phoneHidden ? ' max-[480px]:hidden' : ''}`}
        >
            <div className="bg-black/40 backdrop-blur-md border border-white/10 rounded-2xl p-5 shadow-2xl">
                <div className="flex flex-wrap items-center justify-between gap-2 mb-4 pb-4 border-b border-white/10 group/header">
                    <div className="flex items-center space-x-3">
                        <Activity className="w-5 h-5 text-emerald-400" />
                        <h2 className="text-lg font-medium text-white/90 font-mono tracking-wider">Astrobiology</h2>
                    </div>
                    <div className="flex items-center gap-2">
                        {onPhoneSwitch && (
                            <button
                                type="button"
                                onClick={onPhoneSwitch}
                                className="min-[481px]:hidden min-h-[44px] min-w-[44px] px-2.5 inline-flex items-center justify-center rounded-lg border border-[#C084FC]/40 bg-[#C084FC]/15 text-[11px] font-mono uppercase tracking-wider text-[#E9D5FF] hover:bg-[#C084FC]/25 hover:text-white transition-colors focus-visible:ring-2 focus-visible:ring-[#C084FC] outline-none"
                                aria-label="Telemetry"
                            >
                                Telemetry
                            </button>
                        )}
                        <button
                            onClick={copyReport}
                            className="text-[#7EB8FF]/70 hover:text-white transition-colors focus-visible:ring-2 focus-visible:ring-[#C084FC] outline-none rounded p-1 relative group/copy"
                            aria-label={copied ? "Astrobiology Report Copied" : "Copy Astrobiology Report"}
                            title="Copy Report"
                        >
                            <span className={`absolute -top-6 right-0 text-[10px] text-[#C084FC] transition-opacity whitespace-nowrap ${copied ? 'opacity-100' : 'opacity-0 group-hover/copy:opacity-100 group-focus-visible/copy:opacity-100'}`}>
                                {copied ? 'Copied!' : 'Copy'}
                            </span>
                            {copied ? <Check size={16} className="text-green-400" /> : <Copy size={16} />}
                        </button>
                        {onClose && (
                            <button
                                onClick={onClose}
                                className="text-[#7EB8FF]/70 hover:text-white transition-colors focus-visible:ring-2 focus-visible:ring-[#C084FC] outline-none rounded p-1 relative group/close"
                                aria-label="Close Astrobiology Report"
                                title="Close [Esc]"
                                aria-keyshortcuts="Escape"
                            >
                                <span className="absolute -top-6 left-1/2 -translate-x-1/2 text-[10px] text-[#C084FC] opacity-0 group-hover/close:opacity-100 group-focus-visible/close:opacity-100 transition-opacity whitespace-nowrap">
                                    [Esc] Close
                                </span>
                                <X size={20} />
                            </button>
                        )}
                    </div>
                </div>

                <div className="space-y-4" role="list">
                    <AnimatePresence mode="popLayout">
                        {data.map((planet, i) => (
                            <motion.div 
                                key={planet.planet_id}
                                initial={{ opacity: 0, y: 15, filter: 'blur(5px)' }}
                                animate={{ opacity: 1, y: 0, filter: 'blur(0px)' }}
                                exit={{ opacity: 0, scale: 0.95, filter: 'blur(5px)' }}
                                transition={{ duration: 0.4, delay: i * 0.1, ease: 'easeOut' }}
                                role="listitem"
                                className="bg-white/5 rounded-xl p-4 border border-white/5 relative overflow-hidden"
                            >
                                <div className="flex justify-between items-start mb-3">
                                    <h3 className="text-white/80 font-mono text-sm capitalize flex items-center">
                                        {getClimateIcon(planet.climateState)}
                                        Planet {i + 1}
                                    </h3>
                                    <div className={`px-2 py-0.5 rounded text-xs font-mono font-medium ${
                                        planet.climateState === 'habitable' ? 'bg-emerald-500/20 text-emerald-300' :
                                        planet.climateState === 'snowball' ? 'bg-blue-500/20 text-blue-300' :
                                        planet.climateState === 'moist_greenhouse' ? 'bg-orange-500/20 text-orange-300' :
                                        'bg-red-500/20 text-red-300'
                                    }`}>
                                        {planet.climateState.replace('_', ' ')}
                                    </div>
                                </div>

                                <div className="space-y-2 text-xs font-mono text-white/60">
                                    <div className="flex justify-between">
                                        <span className="flex items-center"><Thermometer className="w-3 h-3 mr-1" /> Temp</span>
                                        <span className={planet.surfaceTemperature_K > 273 && planet.surfaceTemperature_K < 373 ? "text-emerald-400" : ""}>
                                            {((Number.isFinite(planet.surfaceTemperature_K) ? planet.surfaceTemperature_K : 273.15) - 273.15).toFixed(1)}°C
                                        </span>
                                    </div>
                                    <div className="flex justify-between">
                                        <span className="flex items-center"><Droplets className="w-3 h-3 mr-1" /> Habitability</span>
                                        <span>{((Number.isFinite(planet.compositeScore) ? planet.compositeScore : 0) * 100).toFixed(1)}%</span>
                                    </div>
                                    <div className="flex justify-between">
                                        <span className="flex items-center"><ShieldAlert className="w-3 h-3 mr-1" /> Extinction Risk</span>
                                        <span className={`flex items-center gap-1 ${planet.extinctionRiskLevel !== 'none' ? 'text-red-400' : 'text-emerald-400'}`}>
                                            {planet.extinctionRiskLevel === 'none' && <Check size={10} aria-hidden="true" />}
                                            {planet.extinctionRiskLevel === 'sterilized' && <Skull size={10} aria-hidden="true" />}
                                            {planet.extinctionRiskLevel === 'atmosphere_loss' && <Wind size={10} aria-hidden="true" />}
                                            {(planet.extinctionRiskLevel === 'greenhouse' || planet.extinctionRiskLevel === 'snowball') && <Radiation size={10} aria-hidden="true" />}
                                            {planet.extinctionRiskLevel.replace('_', ' ')}
                                        </span>
                                    </div>
                                    
                                    {/* Biomass progress bar */}
                                    <div className="pt-2 mt-2 border-t border-white/10">
                                        <div className="flex justify-between mb-1 text-[10px]">
                                            <span id={`biomass-label-${planet.planet_id}`} className="flex items-center">
                                                <span className="sr-only">Planet {i + 1} </span>
                                                <Dna className="w-3 h-3 mr-1 opacity-60" aria-hidden="true" />
                                                Biomass
                                            </span>
                                            <span>{((Number.isFinite(planet.biomass) ? planet.biomass : 0) * 100).toFixed(1)}%</span>
                                        </div>
                                        <div
                                            className="w-full h-1.5 bg-black/50 rounded-full overflow-hidden"
                                            role="progressbar"
                                            aria-labelledby={`biomass-label-${planet.planet_id}`}
                                            aria-valuenow={Math.round((Number.isFinite(planet.biomass) ? planet.biomass : 0) * 100)}
                                            aria-valuemin={0}
                                            aria-valuemax={100}
                                        >
                                            <div 
                                                className="h-full bg-emerald-400 transition-all duration-300" 
                                                style={{ width: `${Math.max(0, Math.min(100, (Number.isFinite(planet.biomass) ? planet.biomass : 0) * 100))}%` }}
                                            />
                                        </div>
                                    </div>
                                    
                                    {/* Civilization Level */}
                                    {planet.civilizationTier > 0 && (
                                        <div className="pt-2 mt-2 border-t border-white/10 flex justify-between items-center text-xs font-mono">
                                            <span className="text-yellow-400/80 flex items-center">
                                                <Sparkles className={`w-3 h-3 mr-1.5 ${planet.civilizationTier >= 2 ? 'animate-pulse' : ''}`} aria-hidden="true" />
                                                Civilization
                                            </span>
                                            <span className="text-yellow-400 font-bold">Type {planet.civilizationTier}</span>
                                        </div>
                                    )}
                                </div>
                            </motion.div>
                        ))}
                    </AnimatePresence>
                </div>
            </div>
            {/* Screen Reader Announcements */}
            <div className="sr-only" role="region" aria-live="polite">
                {announcement}
            </div>
        </motion.div>
    );
};
