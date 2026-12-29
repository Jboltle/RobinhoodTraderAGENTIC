// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { afterEach, expect, test, vi } from 'vitest'

import { AuthScreen } from './AuthScreen'

const signIn = vi.hoisted(() => vi.fn<(email: string, password: string) => Promise<void>>())
vi.mock('../lib/auth', () => ({ signIn }))

afterEach(() => {
  cleanup()
  signIn.mockReset()
})

const renderScreen = () => {
  const screen = render(
    <QueryClientProvider client={new QueryClient()}>
      <AuthScreen />
    </QueryClientProvider>,
  )
  return {
    ...screen,
    email: screen.getByLabelText('Email'),
    password: screen.getByLabelText('Password') as HTMLInputElement,
    submit: screen.getByRole('button', { name: 'Sign in' }) as HTMLButtonElement,
  }
}

test('asks for the password, hidden, and needs both fields', () => {
  const { email, password, submit } = renderScreen()
  expect(password.type).toBe('password')
  expect(password.autocomplete).toBe('current-password')

  fireEvent.change(email, { target: { value: 'user@example.com' } })
  expect(submit.disabled).toBe(true)
  fireEvent.change(password, { target: { value: 'correct horse battery' } })
  expect(submit.disabled).toBe(false)
})

test('a refused sign-in says why, keeps the email and clears the password', async () => {
  signIn.mockRejectedValue(new Error('Wrong email or password.'))
  const { email, password, submit, findByText } = renderScreen()
  fireEvent.change(email, { target: { value: ' user@example.com ' } })
  fireEvent.change(password, { target: { value: ' spaces kept ' } })
  fireEvent.click(submit)

  await findByText('Wrong email or password.')
  expect(signIn).toHaveBeenCalledWith('user@example.com', ' spaces kept ')
  await waitFor(() => expect(password.value).toBe(''))
})
