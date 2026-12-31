export type ChoicePresenter = (
  labels: (string | null)[],
  point: { x: number; y: number },
) => Promise<number | null>

let presenter: ChoicePresenter | undefined

export function setChoicePresenter(next: ChoicePresenter | undefined) {
  presenter = next
}

export function choicePresenter() {
  return presenter
}
