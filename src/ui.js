import { setFilterDeckCollapsed } from './state.js';

        function getThemeStyles(theme) {
            switch(theme) {
                case 'purple': return { bg: 'grad-purple-glow', badge: 'bg-purple-500/10 text-purple-400 border-purple-500/20' };
                case 'emerald': return { bg: 'grad-emerald', badge: 'bg-emerald-500/10 text-emerald-400 border-emerald-500/20' };
                case 'indigo': return { bg: 'grad-indigo', badge: 'bg-indigo-500/10 text-indigo-400 border-indigo-500/20' };
                case 'obsidian': return { bg: 'grad-obsidian', badge: 'bg-slate-500/10 text-slate-400 border-slate-500/20' };
                case 'crimson': return { bg: 'grad-crimson', badge: 'bg-rose-500/10 text-rose-400 border-rose-500/20' };
                case 'amber': return { bg: 'grad-amber', badge: 'bg-amber-500/10 text-amber-400 border-amber-550/20' };
                case 'teal': return { bg: 'grad-teal', badge: 'bg-teal-500/10 text-teal-400 border-teal-500/20' };
                case 'electric': return { bg: 'grad-electric', badge: 'bg-blue-500/10 text-blue-400 border-blue-500/20' };
                case 'rose': return { bg: 'grad-rose', badge: 'bg-pink-500/10 text-pink-400 border-pink-500/20' };
                case 'bronze': return { bg: 'grad-bronze', badge: 'bg-orange-500/10 text-orange-400 border-orange-500/20' };
                default: return { bg: 'grad-obsidian', badge: 'bg-slate-500/10 text-slate-400 border-slate-500/20' };
            }
        }

        function getNetworkIcon(network) {
            const cleanNet = (network || "").toLowerCase();
            if (cleanNet.includes("visa")) return '<i class="fa-brands fa-cc-visa text-indigo-400"></i>';
            if (cleanNet.includes("mastercard")) return '<i class="fa-brands fa-cc-mastercard text-rose-400"></i>';
            if (cleanNet.includes("amex") || cleanNet.includes("american")) return '<i class="fa-brands fa-cc-amex text-cyan-400"></i>';
            if (cleanNet.includes("jcb")) return '<i class="fa-brands fa-cc-jcb text-blue-400"></i>';
            return '<i class="fa-solid fa-credit-card text-slate-400"></i>';
        }

        function toggleMobileMenu() {
            const menu = document.getElementById("navigationWrapper");
            const icon = document.getElementById("mobileMenuIcon");
            if (menu.classList.contains("hidden")) {
                menu.classList.remove("hidden");
                menu.classList.add("flex");
                icon.className = "fa-solid fa-xmark text-lg";
            } else {
                menu.classList.add("hidden");
                menu.classList.remove("flex");
                icon.className = "fa-solid fa-bars text-lg";
            }
        }

        function toggleFilterDeck() {
            const panel = document.getElementById("collapsibleFilterDeck");
            const icon = document.getElementById("filterDeckToggleIcon");
            if (panel.classList.contains("hidden")) {
                panel.classList.remove("hidden");
                icon.className = "fa-solid fa-chevron-up text-slate-400 text-xs";
                setFilterDeckCollapsed(false);
            } else {
                panel.classList.add("hidden");
                icon.className = "fa-solid fa-chevron-down text-slate-400 text-xs";
                setFilterDeckCollapsed(true);
            }
        }

        function askConfirm(msg, proceedCallback) {
            const modal = document.getElementById("customConfirmModal");
            document.getElementById("confirmModalText").innerText = msg;
            modal.classList.remove("hidden");

            const cleanUp = () => {
                modal.classList.add("hidden");
                document.getElementById("confirmProceedBtn").onclick = null;
                document.getElementById("confirmCancelBtn").onclick = null;
            };

            document.getElementById("confirmProceedBtn").onclick = () => { proceedCallback(); cleanUp(); };
            document.getElementById("confirmCancelBtn").onclick = () => { cleanUp(); };
        }

        function showToast(msg, type = "info") {
            const container = document.getElementById("toastContainer");
            const toast = document.createElement("div");
            toast.className = `px-4 py-3 rounded-xl text-xs font-semibold shadow-xl border backdrop-blur-md transition-all duration-300 transform translate-y-2 opacity-0 ${
                type === 'error' ? 'bg-rose-950/90 text-rose-300 border-rose-800' : 'bg-slate-900/90 text-indigo-300 border-indigo-900'
            }`;
            toast.innerText = msg;
            container.appendChild(toast);
            setTimeout(() => { toast.classList.remove('translate-y-2', 'opacity-0'); }, 10);
            setTimeout(() => {
                toast.classList.add('opacity-0', 'translate-y-[-10px]');
                setTimeout(() => { toast.remove(); }, 300);
            }, 3500);
        }

        function switchTab(tabId) {
            document.querySelectorAll("main > section").forEach(s => s.classList.add("hidden"));
            const targetSec = document.getElementById(`tabContent-${tabId}`);
            if(targetSec) targetSec.classList.remove("hidden");

            document.querySelectorAll("nav button").forEach(btn => {
                btn.className = "px-3.5 py-1.5 rounded-lg text-xs font-semibold tracking-wider transition-all duration-200 text-slate-400 hover:text-slate-100 text-left sm:text-center";
            });
            const activeBtn = document.getElementById(`tabBtn-${tabId}`);
            if(activeBtn) {
                if(tabId === 'cashbackOptimizer') {
                    activeBtn.className = "px-3.5 py-1.5 rounded-lg text-xs font-bold tracking-wider transition-all duration-200 bg-indigo-600 text-white shadow-md text-left sm:text-center border border-indigo-500/20";
                } else {
                    activeBtn.className = "px-3.5 py-1.5 rounded-lg text-xs font-semibold tracking-wider transition-all duration-200 bg-indigo-600 text-white shadow-md text-left sm:text-center";
                }
            }
            
            const menu = document.getElementById("navigationWrapper");
            if (window.innerWidth < 1024) {
                menu.classList.add("hidden");
                menu.classList.remove("flex");
                document.getElementById("mobileMenuIcon").className = "fa-solid fa-bars text-lg";
            }
        }

        function initDatePickers() {
            // Use LOCAL date, not UTC. toISOString() yields the UTC day, which in UTC+8
            // (Malaysia) is yesterday between 00:00–08:00 local — defaulting new entries to
            // the wrong day and feeding a wrong date into the cashback cycle calculation.
            const n = new Date();
            const today = `${n.getFullYear()}-${String(n.getMonth() + 1).padStart(2, '0')}-${String(n.getDate()).padStart(2, '0')}`;
            if(document.getElementById("txDate")) document.getElementById("txDate").value = today;
            if(document.getElementById("sspnDate")) document.getElementById("sspnDate").value = today;
        }

        // From this month (1-12) on, every Year filter also offers next year. A card's cycle is
        // named after the month it ENDS in, so spend after the December cut-off already belongs
        // to next January's cycle; October leaves room to look ahead before that happens.
        const NEXT_YEAR_FROM_MONTH = 10;

        // Years for a Year filter, newest first: this year, next year once it is close, every
        // year found in `dates` ("YYYY-..." strings), and the year already selected -- without
        // that last one, a year reached by a jump button would be dropped on the next refresh.
        function getFilterYears(dates, selected, now = new Date()) {
            const years = new Set([String(now.getFullYear())]);
            if (now.getMonth() + 1 >= NEXT_YEAR_FROM_MONTH) years.add(String(now.getFullYear() + 1));
            [...dates, selected].forEach(d => {
                const y = String(d || '').slice(0, 4);
                if (/^\d{4}$/.test(y)) years.add(y);
            });
            return [...years].sort().reverse();
        }

        // Rebuild a Year <select>, keeping the current selection.
        function fillYearFilter(id, dates) {
            const el = document.getElementById(id);
            if (!el) return;
            const prev = el.value || 'ALL';
            el.innerHTML = '<option value="ALL">All Years</option>' +
                getFilterYears(dates, prev).map(y => `<option value="${y}">${y}</option>`).join('');
            el.value = prev;
        }

export { getThemeStyles, getNetworkIcon, toggleMobileMenu, toggleFilterDeck, askConfirm, showToast, switchTab, initDatePickers, getFilterYears, fillYearFilter };
