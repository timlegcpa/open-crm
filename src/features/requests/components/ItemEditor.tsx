import { ArrowDown, ArrowUp, Trash2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Switch } from '@/components/ui/switch';
import { Textarea } from '@/components/ui/textarea';
import { isSensitive, ITEM_KINDS, KIND_LABELS, LIMITS, type DraftItem, type ItemKind } from '../lib/requests';

/** One item being written: in the builder, and when items are added to a request that is out. */
export function ItemEditor({
  index,
  item,
  count,
  categories,
  tags,
  onChange,
  onMove,
  onRemove,
}: {
  index: number;
  item: DraftItem;
  count: number;
  categories: { key: string; label: string; is_active: boolean }[];
  tags: { key: string; label: string; is_active: boolean }[];
  onChange: (change: Partial<DraftItem>) => void;
  onMove: (by: -1 | 1) => void;
  onRemove: () => void;
}) {
  const n = index + 1;
  const id = `request-item-${index}`;
  const options = (rows: { key: string; label: string; is_active: boolean }[], current: string) =>
    rows.filter((r) => r.is_active || r.key === current);
  return (
    <div className="flex flex-col gap-3 px-4 py-3" role="group" aria-label={`Item ${n}`}>
      <div className="flex flex-wrap items-center gap-2">
        <Select
          value={item.kind}
          onValueChange={(kind: ItemKind) =>
            onChange({
              kind,
              // Bank details stay encrypted; leaving that kind starts a question unmarked.
              sensitive: isSensitive(kind, item.kind === 'question' && item.sensitive),
              required: kind === 'info' ? false : item.required,
            })
          }
        >
          <SelectTrigger className="h-8 w-44 text-xs" aria-label={`Item ${n} kind`}>
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {ITEM_KINDS.map((kind) => (
              <SelectItem key={kind} value={kind}>
                {KIND_LABELS[kind]}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <Select value={item.category} onValueChange={(category) => onChange({ category })}>
          <SelectTrigger className="h-8 w-36 text-xs" aria-label={`Item ${n} category`}>
            <SelectValue placeholder="Category" />
          </SelectTrigger>
          <SelectContent>
            {options(categories, item.category).map((r) => (
              <SelectItem key={r.key} value={r.key}>
                {r.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <Select value={item.tag} onValueChange={(tag) => onChange({ tag })}>
          <SelectTrigger className="h-8 w-32 text-xs" aria-label={`Item ${n} tag`}>
            <SelectValue placeholder="Tag" />
          </SelectTrigger>
          <SelectContent>
            {options(tags, item.tag).map((r) => (
              <SelectItem key={r.key} value={r.key}>
                {r.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <div className="ml-auto flex items-center gap-1">
          <Button size="icon-sm" variant="ghost" aria-label={`Move item ${n} up`} disabled={index === 0} onClick={() => onMove(-1)}>
            <ArrowUp />
          </Button>
          <Button size="icon-sm" variant="ghost" aria-label={`Move item ${n} down`} disabled={index === count - 1} onClick={() => onMove(1)}>
            <ArrowDown />
          </Button>
          <Button size="icon-sm" variant="ghost" aria-label={`Remove item ${n}`} onClick={onRemove}>
            <Trash2 />
          </Button>
        </div>
      </div>
      <div className="flex flex-col gap-1.5">
        <Label htmlFor={`${id}-label`}>{item.kind === 'info' ? 'Note' : 'What you need'}</Label>
        <Input id={`${id}-label`} value={item.label} maxLength={LIMITS.label} onChange={(e) => onChange({ label: e.target.value })} />
      </div>
      <div className="flex flex-col gap-1.5">
        <Label htmlFor={`${id}-details`}>Details (optional)</Label>
        <Textarea id={`${id}-details`} rows={2} value={item.description} maxLength={LIMITS.description} onChange={(e) => onChange({ description: e.target.value })} />
      </div>
      <div className="flex flex-wrap gap-4">
        {item.kind !== 'info' && (
          <div className="flex items-center gap-2">
            <Switch id={`${id}-required`} checked={item.required} onCheckedChange={(required) => onChange({ required })} />
            <Label htmlFor={`${id}-required`} className="font-normal">
              Required
            </Label>
          </div>
        )}
        {item.kind === 'bank' && <p className="text-[12px] text-muted-foreground">Asks for a routing number, an account number and checking or savings. Always stored encrypted.</p>}
        {item.kind === 'question' && (
          <div className="flex items-center gap-2">
            <Switch id={`${id}-sensitive`} checked={item.sensitive} onCheckedChange={(sensitive) => onChange({ sensitive })} />
            <Label htmlFor={`${id}-sensitive`} className="font-normal">
              Sensitive: store the answer encrypted
            </Label>
          </div>
        )}
      </div>
    </div>
  );
}
