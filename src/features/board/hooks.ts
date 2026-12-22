import { useMemo } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useByKey, usePickList } from '@/hooks/usePickLists';
import { BOARD_STAGES, boardKeys, getBoardSettings, listIssues, listOpenWorkItems, listWorkItemEvents, WORK_ITEM_TYPES } from './api';
import { boardColumns } from './board';

/** The lanes (labels, colours, order, and how long Done keeps a card) and the rows by key. */
export function useBoardStages() {
  const query = usePickList(BOARD_STAGES);
  const rows = useByKey(query.data);
  // Only the Done hint waits on this: the board draws without it, and never names a number it has not read.
  const settings = useQuery({ queryKey: boardKeys.settings(), queryFn: getBoardSettings, staleTime: 5 * 60_000 });
  const autoArchiveDays = settings.data?.auto_archive_days ?? null;
  const columns = useMemo(() => boardColumns(rows, autoArchiveDays), [rows, autoArchiveDays]);
  return { query, rows, columns };
}

/** The work item types and the rows by key. */
export function useWorkItemTypes() {
  const query = usePickList(WORK_ITEM_TYPES);
  const rows = useByKey(query.data);
  return { query, rows };
}

/** Every card on the board. */
export function useOpenWorkItems() {
  return useQuery({ queryKey: boardKeys.open(), queryFn: listOpenWorkItems, staleTime: 2 * 60_000 });
}

/**
 * The one definition of the history read. The board (each card's last note, the card
 * panel) and the Activity tab share it, so a note or a move written from either settles
 * both. There must be no second, lighter wiring of it.
 */
export function useBoardHistory() {
  return useQuery({ queryKey: boardKeys.events(), queryFn: listWorkItemEvents, staleTime: 2 * 60_000 });
}

/** Every issue on the board. One read for the cards' progress and the card panel, so they cannot disagree. */
export function useBoardIssues() {
  return useQuery({ queryKey: boardKeys.issues(), queryFn: listIssues, staleTime: 2 * 60_000 });
}
