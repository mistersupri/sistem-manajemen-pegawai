'use client';

import { useState } from 'react';
import { CircleCheck, CircleX, X } from 'lucide-react';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Textarea } from '@/components/ui/textarea';
import { Field, fieldProps } from '@/components/app/field';
import { api, useAction } from '@/components/app/api-client';
import { confirmDialog } from '@/components/app/confirm-dialog';
import { useBulk } from '@/components/app/bulk-select';

interface Outcome { done: number; skipped: { name: string; reason: string }[] }

/**
 * Bilah aksi untuk pengajuan terpilih: setujui sekaligus, atau tolak dengan satu catatan untuk semuanya.
 * Dipakai di Koreksi Absensi dan Cuti & Izin; hasil per pengajuan (berhasil dan dilewati) tampil setelahnya.
 */
export function DecisionBulkBar({ url, noun, approveNote }: { url: string; noun: string; approveNote: string }) {
  const { selected, clear } = useBulk();
  const { pending, fields, error, run } = useAction();
  const [rejecting, setRejecting] = useState(false);
  const [note, setNote] = useState('');
  const [result, setResult] = useState<{ title: string; outcome: Outcome } | null>(null);
  const ids = [...selected];
  const send = async (approve: boolean) => {
    const r = await run(() => api<Outcome>('POST', url, { ids, approve, note: approve ? null : note }), { refresh: true });
    if (r) { setResult({ title: approve ? `Setujui ${noun}` : `Tolak ${noun}`, outcome: r }); setRejecting(false); setNote(''); clear(); }
  };
  if (!ids.length && !result) return null;
  return (
    <>
      {ids.length > 0 && (
        <div role="region" aria-label="Aksi untuk pengajuan terpilih" className="sticky bottom-3 z-20 mx-3 mb-3 flex flex-wrap items-center gap-2 rounded-xl border bg-card p-2.5 shadow-lg max-md:bottom-[calc(5.5rem+env(safe-area-inset-bottom))]">
          <span className="px-2 text-sm font-medium"><span className="tabular-nums">{ids.length}</span> {noun} dipilih</span>
          <div className="flex flex-1 flex-wrap items-center gap-2">
            <Button size="sm" disabled={pending} onClick={async () => {
              if (await confirmDialog({ title: `Setujui ${ids.length} ${noun}?`, description: approveNote, confirmLabel: 'Setujui semua' })) await send(true);
            }}><CircleCheck />Setujui</Button>
            <Button size="sm" variant="outline-destructive" disabled={pending} onClick={() => setRejecting(true)}><CircleX />Tolak</Button>
          </div>
          <Button size="sm" variant="ghost" onClick={clear}><X />Batal pilih</Button>
        </div>
      )}

      <Dialog open={rejecting} onOpenChange={setRejecting}>
        <DialogContent className="sm:max-w-md">
          <form className="grid gap-4" onSubmit={async (e) => { e.preventDefault(); await send(false); }}>
            <DialogHeader><DialogTitle>Tolak {ids.length} {noun}?</DialogTitle><DialogDescription>Keputusan tidak bisa diubah. Catatan ini dikirim ke semua pemohon, jadi tulis alasan yang berlaku untuk semuanya.</DialogDescription></DialogHeader>
            {error && <Alert variant="destructive"><AlertDescription>{error}</AlertDescription></Alert>}
            <Field id="bulk-note" label="Alasan penolakan" error={fields.note} required>
              <Textarea {...fieldProps('bulk-note', fields.note)} name="note" rows={3} value={note} onChange={(e) => setNote(e.target.value)} maxLength={1000} required />
            </Field>
            <DialogFooter><Button type="button" variant="outline" onClick={() => setRejecting(false)}>Batal</Button><Button type="submit" variant="destructive" disabled={pending || !note.trim()}>{pending ? 'Memproses...' : 'Tolak semua'}</Button></DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      <Dialog open={!!result} onOpenChange={(o) => { if (!o) setResult(null); }}>
        <DialogContent className="sm:max-w-lg">
          <DialogHeader><DialogTitle>{result?.title}</DialogTitle><DialogDescription>{result?.outcome.done} berhasil{result?.outcome.skipped.length ? `, ${result.outcome.skipped.length} dilewati` : ''}.</DialogDescription></DialogHeader>
          {result && result.outcome.skipped.length > 0 && (
            <Alert variant="warning">
              <AlertTitle>Dilewati</AlertTitle>
              <AlertDescription>
                <ul className="mt-1 grid max-h-60 gap-1 overflow-y-auto text-sm">
                  {result.outcome.skipped.map((s, i) => <li key={i}><b>{s.name}</b>: {s.reason}</li>)}
                </ul>
              </AlertDescription>
            </Alert>
          )}
          <DialogFooter><Button onClick={() => setResult(null)}>Tutup</Button></DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
