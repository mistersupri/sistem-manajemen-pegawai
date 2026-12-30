import Link from 'next/link';
import { CALENDAR_LEGEND, type CalendarCell } from '@/lib/services/reports';
import { HARI_PENDEK } from '@/lib/time';
import { cn } from '@/lib/utils';

type Column = { date: string; day: number; weekday: number; weekend: boolean; holiday: { name: string; kind: string } | null; isToday: boolean };

const STATUS_TEXT: Record<string, string> = { H: 'Hadir', T: 'Terlambat', DL: 'Dinas luar', I: 'Izin', S: 'Sakit', C: 'Cuti', A: 'Alfa', AW: 'Alfa awal', AK: 'Alfa akhir', L: 'Libur', '-': 'Belum terlewati' };
// Senin di kolom pertama; getUTCDay memberi 0 untuk Minggu.
const WEEK = [1, 2, 3, 4, 5, 6, 0];

/** Kalender satu bulan untuk satu pegawai: tiap hari menampilkan kode status dan jam masuk/pulang. */
export function MonthCalendar({ columns, cells, detailHref }: { columns: Column[]; cells: CalendarCell[]; detailHref: (date: string) => string }) {
  const lead = (columns[0].weekday + 6) % 7;
  const slots: (number | null)[] = [...Array<null>(lead).fill(null), ...columns.map((_, i) => i)];
  while (slots.length % 7) slots.push(null);
  return (
    <div className="grid gap-3">
      <ul className="flex flex-wrap gap-x-4 gap-y-2 text-xs text-muted-foreground" aria-label="Keterangan kode">
        {CALENDAR_LEGEND.map(([code, label]) => <li key={code} className="flex items-center gap-1.5"><span className={cn('cal-code', `c-${code === '-' ? 'x' : code}`)}>{code}</span>{label}</li>)}
      </ul>
      <div className="overflow-x-auto rounded-xl border bg-card" role="region" aria-label="Kalender kehadiran bulan ini" tabIndex={0}>
        <div className="grid min-w-[44rem] grid-cols-7 divide-x divide-y">
          {WEEK.map((w) => <div key={w} className="bg-muted px-2 py-2 text-center text-xs font-semibold text-muted-foreground">{HARI_PENDEK[w]}</div>)}
          {slots.map((idx, n) => {
            if (idx === null) return <div key={`k${n}`} className="min-h-24 bg-muted/40" aria-hidden />;
            const col = columns[idx];
            const cell = cells[idx];
            const off = cell.code === 'L' || col.weekend || !!col.holiday;
            const label = `${col.date}: ${cell.code ? STATUS_TEXT[cell.code] ?? cell.code : 'belum terjadi'}${cell.checkIn ? `, masuk ${cell.checkIn}` : ''}${cell.checkOut ? `, pulang ${cell.checkOut}` : ''}${cell.corrected ? ', sudah dikoreksi' : ''}${col.holiday ? `, ${col.holiday.name}` : cell.note ? `, ${cell.note}` : ''}`;
            const inner = (
              <>
                <span className="flex items-start justify-between gap-1">
                  <span className={cn('grid size-6 place-items-center rounded-full text-xs font-semibold tabular-nums', col.isToday && 'bg-primary text-primary-foreground')}>{col.day}</span>
                  {cell.code && <span className={cn('cal-code', `c-${cell.code === '-' ? 'x' : cell.code}`)}>{cell.code}</span>}
                </span>
                {col.holiday && <span className="mt-1 line-clamp-2 text-[11px] leading-tight text-muted-foreground">{col.holiday.name}</span>}
                {cell.code && cell.code !== 'L' && cell.code !== '-' && (cell.checkIn || cell.checkOut || cell.status !== 'ALFA') && (
                  <span className="mt-1 grid">
                    <span className={cn('cal-time', cell.checkIn ? 'in' : cell.missingIn ? 'warn' : 'none')}>{cell.checkIn ?? '--:--'}</span>
                    <span className={cn('cal-time', cell.checkOut ? 'out' : cell.missingOut ? 'warn' : 'none')}>{cell.checkOut ?? '--:--'}</span>
                  </span>
                )}
                {cell.corrected && <span className="cal-fix mt-1 w-fit">✓ Dikoreksi</span>}
              </>
            );
            return (
              <div key={col.date} className={cn('min-h-24', off && 'bg-muted/50')}>
                {cell.code ? <Link href={detailHref(col.date)} title={label} aria-label={label} className="block h-full p-2 transition-colors duration-150 hover:bg-secondary/70">{inner}</Link> : <div className="h-full p-2" aria-label={label}>{inner}</div>}
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}
