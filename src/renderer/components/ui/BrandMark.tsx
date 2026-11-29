import vastIcon from '../../../../assets/logos/vasticon.png'
import vastWordmark from '../../../../assets/logos/vast.png'

export function BrandMark({ compact = false }: { compact?: boolean }): JSX.Element {
  return (
    <div className="flex items-center gap-3">
      <img
        src={vastIcon}
        alt="Vast"
        draggable={false}
        className="h-9 w-9 shrink-0 origin-center scale-110 select-none object-contain"
      />
      {!compact && (
        <img
          src={vastWordmark}
          alt=""
          aria-hidden="true"
          draggable={false}
          className="vast-brand-wordmark pointer-events-none h-[14px] w-auto shrink-0 select-none"
        />
      )}
    </div>
  )
}
