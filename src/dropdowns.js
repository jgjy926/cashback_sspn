import { database } from './state.js';
import { getCashbackCycleDay, getTransactionCycle } from './calc.js';
import { handleTxCardChange } from './transactions.js';
import { fillYearFilter } from './ui.js';

        function populateDropdownOptions() {
            const txCard = document.getElementById("txCard");
            if(txCard) {
                txCard.innerHTML = database.cards.map(c => {
                    const last4Suffix = c.last4 ? ` (•••• ${c.last4})` : '';
                    return `<option value="${c.id}">${c.name}${last4Suffix}</option>`;
                }).join('');
                handleTxCardChange();
            }
            const txIntSel = document.getElementById("txInternalCategory");
            if(txIntSel) txIntSel.innerHTML = database.settings.internalCategories.map(cat => `<option value="${cat}">${cat}</option>`).join('');

            const chSel = document.getElementById("sspnChannel");
            if(chSel) chSel.innerHTML = database.settings.sspnChannels.map(i => `<option value="${i}">${i}</option>`).join('');
            const devSel = document.getElementById("sspnDevice");
            if(devSel) devSel.innerHTML = database.settings.sspnDevices.map(i => `<option value="${i}">${i}</option>`).join('');
            const metSel = document.getElementById("sspnMethod");
            if(metSel) metSel.innerHTML = database.settings.sspnMethods.map(i => `<option value="${i}">${i}</option>`).join('');
        }

        function populateFilterBanksAndYears() {
            const banks = new Set();
            database.cards.forEach(c => {
                if (c.bank) banks.add(c.bank.trim());
            });
            const bankSel = document.getElementById("filterBank");
            if (bankSel) {
                const prevVal = bankSel.value || "ALL";
                const sortedBanks = Array.from(banks).sort();
                bankSel.innerHTML = '<option value="ALL">All Banks</option>' + 
                    sortedBanks.map(b => `<option value="${b}">${b}</option>`).join('');
                bankSel.value = Array.from(bankSel.options).some(o => o.value === prevVal) ? prevVal : "ALL";
            }

            // The CC filter selects billing cycles, so list the year each transaction's cycle ends in
            // (28 Dec can fall in next January's cycle) as well as the year it was made.
            const txDates = database.transactions.filter(t => t.date).flatMap(t =>
                [t.date, getTransactionCycle(t.date, getCashbackCycleDay(database.cards.find(c => c.id === t.cardId)))]);
            const dates = [...txDates, ...database.sspnRecords.map(r => r.date)];
            fillYearFilter("filterYear", dates);
            fillYearFilter("sspnFilterYear", dates);
        }

export { populateDropdownOptions, populateFilterBanksAndYears };
